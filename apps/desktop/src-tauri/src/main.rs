#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod paths;
mod process_guard;
mod sidecar;
mod system;
mod tray;
mod updater;

use sidecar::SidecarManager;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::Path;
#[cfg(test)]
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use system::user_error;
use tauri::{Manager, RunEvent};

const WAKE_PREFIX: &str = "OMNIBOX_WAKE:";
const WAKE_ACK: &[u8] = b"OMNIBOX_OK\n";

struct InstanceLock {
    _file: File,
    stop: Arc<AtomicBool>,
    wake: Arc<WakeState>,
}

struct WakeState {
    inner: Mutex<WakeInner>,
}

struct WakeInner {
    handler: Option<Arc<dyn Fn() + Send + Sync>>,
    pending: bool,
}

impl WakeState {
    fn new() -> Self {
        Self {
            inner: Mutex::new(WakeInner {
                handler: None,
                pending: false,
            }),
        }
    }

    fn fire(&self) {
        let callback = if let Ok(mut state) = self.inner.lock() {
            if let Some(callback) = state.handler.as_ref() {
                Some(Arc::clone(callback))
            } else {
                state.pending = true;
                None
            }
        } else {
            None
        };
        // Never invoke application code while holding the registration mutex.
        if let Some(callback) = callback {
            callback();
        }
    }

    fn set_handler(&self, callback: Arc<dyn Fn() + Send + Sync>) {
        let pending = if let Ok(mut state) = self.inner.lock() {
            state.handler = Some(Arc::clone(&callback));
            std::mem::take(&mut state.pending)
        } else {
            false
        };
        // Installation and consuming the queued wake are one atomic state change:
        // a concurrent fire is either queued above or sees the installed handler.
        if pending {
            callback();
        }
    }
}

impl Drop for InstanceLock {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        // Keep the inode in place. Unlinking an owned Unix lock allows another
        // process to create a second inode and bypass the original owner's lock.
    }
}

fn parse_instance_lock(contents: &str) -> Option<(u32, u16, String)> {
    let mut lines = contents.lines();
    let pid = lines.next()?.trim().parse().ok().filter(|pid| *pid > 0)?;
    let port = lines.next()?.trim().parse().ok().filter(|port| *port > 0)?;
    let token = lines.next()?.trim();
    if token.len() != 64 || !token.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some((pid, port, token.to_owned()))
}

fn try_wake(addr: SocketAddr, token: &str) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(400)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    if stream
        .write_all(format!("{WAKE_PREFIX}{token}\n").as_bytes())
        .is_err()
    {
        return false;
    }
    let mut buf = [0u8; WAKE_ACK.len()];
    stream.read_exact(&mut buf).is_ok() && buf == WAKE_ACK
}

fn handle_wake_stream(stream: &mut TcpStream, token: &str, on_wake: impl FnOnce()) -> bool {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
    let expected = format!("{WAKE_PREFIX}{token}\n");
    let mut buf = vec![0u8; expected.len()];
    if stream.read_exact(&mut buf).is_err() || buf != expected.as_bytes() {
        return false;
    }
    on_wake();
    stream.write_all(WAKE_ACK).is_ok()
}

fn serve_instance_wake(
    listener: TcpListener,
    token: String,
    wake: Arc<WakeState>,
    stop: Arc<AtomicBool>,
) {
    let active = Arc::new(AtomicUsize::new(0));
    while !stop.load(Ordering::Acquire) {
        match listener.accept() {
            Ok((mut stream, _)) => {
                // A slow client cannot block other launch requests or create
                // unbounded worker threads. Each accepted read is time-limited.
                if active.load(Ordering::Acquire) >= 8 {
                    continue;
                }
                active.fetch_add(1, Ordering::AcqRel);
                let active_thread = Arc::clone(&active);
                let wake = Arc::clone(&wake);
                let token = token.clone();
                if thread::Builder::new()
                    .name("omnibox-wake-client".into())
                    .spawn(move || {
                        handle_wake_stream(&mut stream, &token, || wake.fire());
                        active_thread.fetch_sub(1, Ordering::AcqRel);
                    })
                    .is_err()
                {
                    active.fetch_sub(1, Ordering::AcqRel);
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }
}

fn acquire_instance_file(path: &Path) -> std::io::Result<Option<File>> {
    if fs::symlink_metadata(path).is_ok_and(|meta| !meta.is_file()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "instance lock is not a regular file",
        ));
    }
    let mut options = OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0);
    }
    let file = match options.open(path) {
        #[cfg(windows)]
        Err(err) if matches!(err.raw_os_error(), Some(32 | 33)) => return Ok(None),
        result => result?,
    };
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        extern "C" {
            fn flock(
                fd: std::os::raw::c_int,
                operation: std::os::raw::c_int,
            ) -> std::os::raw::c_int;
        }
        // flock belongs to this open file description and is released on close.
        if unsafe { flock(file.as_raw_fd(), 2 | 4) } != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::WouldBlock {
                return Ok(None);
            }
            return Err(err);
        }
    }
    Ok(Some(file))
}

fn claim_single_instance(data_dir: &Path) -> Result<Option<InstanceLock>, String> {
    let lock_path = data_dir.join("instance.lock");
    let wake_path = data_dir.join("instance.wake");
    let Some(file) = acquire_instance_file(&lock_path)
        .map_err(|err| user_error("GPTBox 暂时无法启动，请检查数据文件夹是否可写后再试", err))?
    else {
        // The operating system, never TCP responsiveness or age, decides ownership.
        // Metadata is separate so Windows can keep the lock handle share_mode(0).
        for _ in 0..8 {
            if let Ok(contents) = fs::read_to_string(&wake_path) {
                if let Some((_pid, port, token)) = parse_instance_lock(&contents) {
                    if try_wake(SocketAddr::from(([127, 0, 0, 1], port)), &token) {
                        return Ok(None);
                    }
                }
            }
            thread::sleep(Duration::from_millis(50));
        }
        return Err("GPTBox 已经在运行，暂时未能唤醒窗口，请从菜单栏或托盘打开它".into());
    };
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| user_error("GPTBox 暂时无法启动，请确认本机回环网络可用后再试", e))?;
    listener
        .set_nonblocking(true)
        .map_err(|e| user_error("GPTBox 暂时无法启动，请稍候再试", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| user_error("GPTBox 暂时无法启动，请稍候再试", e))?
        .port();
    let mut nonce = [0u8; 32];
    getrandom::getrandom(&mut nonce)
        .map_err(|e| user_error("GPTBox 暂时无法安全启动，请稍候再试", e))?;
    let token = hex::encode(nonce);
    paths::atomic_write_private_file(
        &wake_path,
        format!("{}\n{port}\n{token}\n", std::process::id()).as_bytes(),
    )?;
    let wake = Arc::new(WakeState::new());
    let stop = Arc::new(AtomicBool::new(false));
    let wake_thread = Arc::clone(&wake);
    let stop_thread = Arc::clone(&stop);
    thread::Builder::new()
        .name("gptbox-instance-wake".into())
        .spawn(move || serve_instance_wake(listener, token, wake_thread, stop_thread))
        .map_err(|e| user_error("GPTBox 暂时无法启动，请稍候再试", e))?;
    Ok(Some(InstanceLock {
        _file: file,
        stop,
        wake,
    }))
}

fn main() {
    let data_dir =
        paths::ensure_omnibox_private_data_dir().expect("GPTBox 暂时无法启动，请查看下方原因");
    let instance = match claim_single_instance(&data_dir) {
        Ok(Some(lock)) => lock,
        Ok(None) => return,
        Err(err) => panic!("{err}"),
    };
    let sidecar_manager = SidecarManager::new().expect("GPTBox 暂时无法启动，请查看下方原因");

    let app = tauri::Builder::default()
        .manage(sidecar_manager)
        .manage(instance)
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("window-surfaces")
                .on_navigation(|webview, url| tray::window_accepts_url(webview.label(), url))
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();
            if let Some(lock) = app.try_state::<InstanceLock>() {
                let app_for_wake = handle.clone();
                lock.wake.set_handler(Arc::new(move || {
                    let app = app_for_wake.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        if let Err(err) = tray::focus_workbench(&app, None) {
                            tray::show_window_error(&app, &err);
                        }
                    });
                }));
            }

            // The WebView awaits ensure_sidecar_running; the mutex coalesces both windows.
            // 1. 应用 macOS 原生毛玻璃材质与浮窗圆角外观（非 macOS 或无头环境静默忽略）
            tray::apply_native_window_chrome(&handle);

            // 2. 初始化 macOS 菜单栏模板图标 / Windows 系统托盘及气泡浮窗
            tray::setup_system_tray(&handle)?;

            // 3. 主工作台关闭按钮改为隐藏至托盘常驻（点击托盘菜单「退出 GPTBox」才彻底退出）
            tray::bind_workbench_lifetime(&handle);
            autostart::on_app_ready(&handle);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            paths::get_platform_host_paths,
            process_guard::probe_all_hosts,
            process_guard::open_desktop_host,
            process_guard::safe_restart_host_for_cdp,
            sidecar::get_loopback_connection_info,
            sidecar::ensure_sidecar_running,
            tray::open_tray_popover,
            tray::open_workbench_window,
            tray::close_gptbox_safely,
            tray::close_omnibox_safely,
            tray::set_tray_attention,
            autostart::get_launch_preferences,
            autostart::set_launch_at_login,
            autostart::set_auto_open_chatgpt,
            autostart::set_auto_open_antigravity,
            autostart::set_hide_dock_when_closed,
            autostart::set_auto_check_updates,
            autostart::copy_environment_diagnostics,
            updater::get_app_metadata,
            updater::check_for_updates,
            updater::open_data_dir,
            updater::open_external_url,
        ])
        .build(tauri::generate_context!())
        .expect("GPTBox 窗口未能打开，请重新打开应用后再试");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            let app = app_handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = tray::focus_workbench(&app, None) {
                    tray::show_window_error(&app, &err);
                }
            });
        }
        RunEvent::ExitRequested { .. } => {
            tray::mark_exiting();
        }
        RunEvent::Exit => {
            if let Some(sidecar) = app_handle.try_state::<SidecarManager>() {
                sidecar.shutdown();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir()
                .join(format!("omnibox-instance-{}-{nonce}", std::process::id()));
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn startup_wake_is_delivered_once_for_each_handler_install_order() {
        for order in 0..3 {
            for _ in 0..64 {
                let wake = Arc::new(WakeState::new());
                let calls = Arc::new(AtomicUsize::new(0));
                let callback_wake = Arc::downgrade(&wake);
                let callback_calls = Arc::clone(&calls);
                let callback: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                    if order != 2 {
                        assert!(
                            callback_wake.upgrade().unwrap().inner.try_lock().is_ok(),
                            "callback must run outside the state lock"
                        );
                    }
                    callback_calls.fetch_add(1, Ordering::SeqCst);
                });
                match order {
                    0 => {
                        wake.fire();
                        wake.set_handler(Arc::clone(&callback));
                    }
                    1 => {
                        wake.set_handler(Arc::clone(&callback));
                        wake.fire();
                    }
                    _ => {
                        let barrier = Arc::new(std::sync::Barrier::new(2));
                        let worker_barrier = Arc::clone(&barrier);
                        let worker_wake = Arc::clone(&wake);
                        let worker = thread::spawn(move || {
                            worker_barrier.wait();
                            worker_wake.fire();
                        });
                        barrier.wait();
                        wake.set_handler(Arc::clone(&callback));
                        worker.join().unwrap();
                    }
                }
                assert_eq!(
                    calls.load(Ordering::SeqCst),
                    1,
                    "lost or duplicated startup wake"
                );
                // Replacing the callback must not replay an already consumed wake.
                wake.set_handler(callback);
                assert_eq!(calls.load(Ordering::SeqCst), 1);
            }
        }
    }

    #[test]
    fn instance_lock_parses_pid_and_wake_port() {
        assert_eq!(
            parse_instance_lock(&format!("1234\n54321\n{}\n", "ab".repeat(32))),
            Some((1234, 54321, "ab".repeat(32)))
        );
        assert!(parse_instance_lock("0\n1\n").is_none());
        assert!(parse_instance_lock("abc\n12\n").is_none());
        assert!(parse_instance_lock("12\n").is_none());
    }

    #[test]
    fn wake_protocol_roundtrip_and_rejects_foreign_clients() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            assert!(handle_wake_stream(&mut stream, &"ab".repeat(32), || {}));
            let (mut other, _) = listener.accept().unwrap();
            assert!(!handle_wake_stream(
                &mut other,
                &"ab".repeat(32),
                || panic!("foreign client")
            ));
        });
        assert!(try_wake(addr, &"ab".repeat(32)));
        let mut foreign = TcpStream::connect_timeout(&addr, Duration::from_secs(1)).unwrap();
        foreign.write_all(b"nope\n").unwrap();
        thread.join().unwrap();
    }

    #[test]
    fn second_instance_wakes_the_primary_instead_of_starting() {
        let scratch = Scratch::new();
        let primary = claim_single_instance(&scratch.0)
            .unwrap()
            .expect("first instance owns the lock");
        assert!(claim_single_instance(&scratch.0).unwrap().is_none());
        drop(primary);
        assert!(claim_single_instance(&scratch.0).unwrap().is_some());
    }

    #[test]
    fn an_owned_lock_is_never_removed_when_the_owner_is_unresponsive() {
        let scratch = Scratch::new();
        let path = scratch.0.join("instance.lock");
        let owner = acquire_instance_file(&path).unwrap().unwrap();
        assert!(claim_single_instance(&scratch.0).is_err());
        assert!(path.exists());
        assert!(acquire_instance_file(&path).unwrap().is_none());
        drop(owner);
        assert!(acquire_instance_file(&path).unwrap().is_some());
    }

    #[test]
    fn a_slow_wake_client_does_not_block_a_valid_launch() {
        let scratch = Scratch::new();
        let primary = claim_single_instance(&scratch.0).unwrap().unwrap();
        let (_, port, token) =
            parse_instance_lock(&fs::read_to_string(scratch.0.join("instance.wake")).unwrap())
                .unwrap();
        let slow = TcpStream::connect(("127.0.0.1", port)).unwrap();
        assert!(try_wake(SocketAddr::from(([127, 0, 0, 1], port)), &token));
        drop(slow);
        drop(primary);
    }

    #[test]
    fn stale_unowned_lock_is_reused() {
        let scratch = Scratch::new();
        let dead_port = {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.local_addr().unwrap().port()
        };
        fs::write(scratch.0.join("instance.lock"), format!("1\n{dead_port}\n")).unwrap();
        assert!(claim_single_instance(&scratch.0).unwrap().is_some());
    }
}
