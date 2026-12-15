use crate::paths::{
    candidate_host_binaries, compute_native_home_hash, resolve_host_native_home, HostKind,
};
use crate::system::{output_before, user_error};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::SystemTime;
use std::time::{Duration, Instant};

const SAFE_RESTART_CDP_WAIT: Duration = Duration::from_secs(10);
/// 首次温和退出后，UI 主进程仍在则把宿主调到前台，再请求一次退出。
const SAFE_QUIT_ACTIVATE_AFTER: Duration = Duration::from_secs(2);
/// 安全重启只等到这一刻；到点放弃，绝不 SIGKILL / forceTerminate。
const SAFE_QUIT_DEADLINE: Duration = Duration::from_secs(15);
const SAFE_QUIT_POLL: Duration = Duration::from_millis(150);
const SAFE_QUIT_SETTLE: Duration = Duration::from_millis(300);

/// 对齐 @gptbox/shared 的 HostConnectionState + 签名与路径诊断元数据
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostGuardStatus {
    pub host: HostKind,
    pub installed: bool,
    pub running: bool,
    pub cdp_connected: bool,
    pub needs_safe_restart_for_cdp: bool,
    pub capabilities: Vec<&'static str>,
    pub resolved_binary: Option<String>,
    pub native_home_hash: Option<String>,
    pub cdp_loopback_port: Option<u16>,
    pub signature_verified: bool,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeRestartRequest {
    pub host: HostKind,
    /// 架构共识 #09：必须由用户主动确认后才执行优雅重启，严禁后台静默重启
    pub user_confirmed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeRestartReceipt {
    pub host: HostKind,
    pub graceful_exit_completed: bool,
    pub relaunched_with_loopback_cdp: bool,
    pub binary_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopHostOpenReceipt {
    pub ok: bool,
    pub launched: bool,
    pub activated: bool,
    pub message: String,
}

pub const SUPPORTED_HOSTS: [HostKind; 1] = [HostKind::Codex];

static DESKTOP_OPEN_LOCK: Mutex<()> = Mutex::new(());

pub fn ensure_codex_host(host: HostKind) -> Result<(), String> {
    if host == HostKind::Codex {
        Ok(())
    } else {
        Err(format!(
            "GPTBox 仅支持 ChatGPT 桌面端，暂不支持操作 {}",
            host.display_name()
        ))
    }
}

fn desktop_app_name(host: HostKind) -> &'static str {
    match host {
        HostKind::Antigravity => "Antigravity",
        HostKind::Codex => "ChatGPT",
        HostKind::CursorGrok => "Cursor",
        HostKind::Gemini => "Gemini",
    }
}

/// 快捷入口严格对应按钮上的应用；codex 数据源也包含 Codex.app，但不能替代 ChatGPT。
fn is_desktop_candidate(host: HostKind, binary: &Path) -> bool {
    let app = format!("{}.app", desktop_app_name(host));
    let exe = format!("{}.exe", desktop_app_name(host));
    binary.ancestors().any(|p| {
        p.file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(&app))
    }) || binary
        .file_name()
        .is_some_and(|name| name.eq_ignore_ascii_case(&exe))
}

fn resolve_desktop_binary(
    host: HostKind,
    candidates: &[PathBuf],
    snapshot: &ProcessSnapshot,
    mut resolve: impl FnMut(&Path) -> Option<PathBuf>,
) -> Result<PathBuf, String> {
    let installed: Vec<_> = candidates
        .iter()
        .filter(|path| is_desktop_candidate(host, path))
        .filter_map(|path| resolve(path))
        .collect();
    installed
        .iter()
        .find(|binary| gui_main_running(snapshot, binary))
        .or_else(|| installed.first())
        .cloned()
        .ok_or_else(|| {
            format!(
                "未在常见应用目录找到 {}{}，请先安装后再试",
                desktop_app_name(host),
                if cfg!(windows) { ".exe" } else { ".app" }
            )
        })
}

fn desktop_debug_args(host: HostKind, running: bool) -> &'static [&'static str] {
    if !running && host.supports_electron_cdp() {
        &[
            "--remote-debugging-address=127.0.0.1",
            "--remote-debugging-port=0",
        ]
    } else {
        &[]
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_desktop_open_args(
    host: HostKind,
    binary: &Path,
    running: bool,
) -> Result<Vec<std::ffi::OsString>, String> {
    let bundle = install_root(binary)
        .filter(|path| {
            path.extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
        })
        .ok_or_else(|| "找不到完整的应用安装目录，请重新安装后再试".to_string())?;
    let mut args = vec!["-a".into(), bundle.into_os_string()];
    let debug_args = desktop_debug_args(host, running);
    if !debug_args.is_empty() {
        args.push("--args".into());
        args.extend(debug_args.iter().map(std::ffi::OsString::from));
    }
    Ok(args)
}

#[cfg(any(windows, test))]
fn windows_desktop_activate_script(pids: &HashSet<u32>) -> String {
    let mut pids: Vec<_> = pids.iter().copied().collect();
    pids.sort_unstable();
    let pids = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",");
    format!("$shell = New-Object -ComObject WScript.Shell; foreach ($targetPid in @({pids})) {{ if ($shell.AppActivate([int]$targetPid)) {{ exit 0 }} }}; exit 1")
}

#[tauri::command]
pub async fn open_desktop_host(host: HostKind) -> Result<DesktopHostOpenReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || open_installed_desktop_host(host))
        .await
        .map_err(|e| user_error("打开应用的操作中断，请稍候再试", e))?
}

pub fn open_chatgpt_desktop() -> Result<DesktopHostOpenReceipt, String> {
    open_installed_desktop_host(HostKind::Codex)
}

fn open_installed_desktop_host(host: HostKind) -> Result<DesktopHostOpenReceipt, String> {
    ensure_codex_host(host)?;
    // 跨窗口的并发点击也只提交一次启动请求；不退出、不重启宿主。
    let _open = DESKTOP_OPEN_LOCK
        .try_lock()
        .map_err(|_| "正在打开 ChatGPT，请稍候再试".to_string())?;
    if !cfg!(any(target_os = "macos", windows)) {
        return Err("当前系统暂不支持一键打开桌面应用".into());
    }
    // 无法判断运行状态时明确报错，不冒险重复启动。
    let snapshot = snapshot_processes(Instant::now() + Duration::from_secs(3))?;
    let binary = resolve_desktop_binary(
        host,
        &candidate_host_binaries(host),
        &snapshot,
        resolve_real_file,
    )?;
    verify_binary_signature(host, &binary)?;
    // 签名核验可能较慢，执行前重新检查主进程。
    let snapshot = snapshot_processes(Instant::now() + Duration::from_secs(3))?;
    let running = gui_main_running(&snapshot, &binary);
    let error = format!("暂时无法打开 {}，请稍候再试", desktop_app_name(host));

    #[cfg(target_os = "macos")]
    {
        let output = output_before(
            Command::new("/usr/bin/open").args(macos_desktop_open_args(host, &binary, running)?),
            Instant::now() + Duration::from_secs(5),
        )
        .map_err(|e| user_error(&error, e))?;
        if !output.status.success() {
            return Err(user_error(&error, String::from_utf8_lossy(&output.stderr)));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if running {
            let output = output_before(
                Command::new(windows_powershell())
                    .creation_flags(0x08000000)
                    .args([
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        &windows_desktop_activate_script(&main_process_pids(&snapshot, &binary)),
                    ]),
                Instant::now() + Duration::from_secs(5),
            )
            .map_err(|e| user_error(&error, e))?;
            if !output.status.success() {
                return Err(format!(
                    "{} 已在运行，但暂时无法置前，请从任务栏打开",
                    desktop_app_name(host)
                ));
            }
        } else {
            let mut child = Command::new(&binary)
                .creation_flags(0x00000008)
                .args(desktop_debug_args(host, false))
                .spawn()
                .map_err(|e| user_error(&error, e))?;
            thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
    DISPLAY_PROBES.invalidate();
    Ok(DesktopHostOpenReceipt {
        ok: true,
        launched: !running,
        activated: running,
        message: format!(
            "{} {}",
            desktop_app_name(host),
            if running { "已唤醒" } else { "已打开" }
        ),
    })
}

/// 供启动时“自动打开 ChatGPT”复用：仅当确认 ChatGPT 尚未运行时，经官方 OpenAI 验签后带回环 CDP 参数拉起。
pub fn auto_open_verified_chatgpt_if_absent() -> Result<bool, String> {
    let _open = DESKTOP_OPEN_LOCK
        .try_lock()
        .map_err(|_| "正在检查 ChatGPT 启动状态，请稍候".to_string())?;
    if !cfg!(any(target_os = "macos", windows)) {
        return Ok(false);
    }
    let snapshot = snapshot_processes(Instant::now() + Duration::from_secs(3))?;
    let binary = resolve_desktop_binary(
        HostKind::Codex,
        &candidate_host_binaries(HostKind::Codex),
        &snapshot,
        resolve_real_file,
    )?;
    if gui_main_running(&snapshot, &binary) {
        return Ok(false);
    }
    verify_binary_signature(HostKind::Codex, &binary)?;
    let snapshot = snapshot_processes(Instant::now() + Duration::from_secs(3))?;
    if gui_main_running(&snapshot, &binary) {
        return Ok(false);
    }
    let error = "暂时无法自动打开 ChatGPT，请稍候手动打开";

    #[cfg(target_os = "macos")]
    {
        let bundle = host_app_bundle(&binary)?.to_string_lossy().into_owned();
        let args = crate::autostart::chatgpt_autostart_arguments(
            crate::autostart::should_auto_open_chatgpt(true, Some(false)),
            Some(&bundle),
        )
        .ok_or_else(|| "拒绝使用非官方 ChatGPT 应用路径".to_string())?;
        let output = output_before(
            Command::new("/usr/bin/open").args(&args),
            Instant::now() + Duration::from_secs(5),
        )
        .map_err(|e| user_error(error, e))?;
        if !output.status.success() {
            return Err(user_error(error, String::from_utf8_lossy(&output.stderr)));
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut child = Command::new(&binary)
            .creation_flags(0x00000008)
            .args(desktop_debug_args(HostKind::Codex, false))
            .spawn()
            .map_err(|e| user_error(error, e))?;
        thread::spawn(move || {
            let _ = child.wait();
        });
    }
    DISPLAY_PROBES.invalidate();
    Ok(true)
}

impl HostKind {
    /// GPTBox 仅对官方 ChatGPT / Codex 启用用户确认后的安全重启与回环 CDP。
    pub fn supports_electron_cdp(&self) -> bool {
        matches!(self, HostKind::Codex)
    }

    fn restart_app_name(&self) -> &'static str {
        match self {
            HostKind::Codex => "ChatGPT",
            HostKind::CursorGrok => "Cursor",
            _ => self.display_name(),
        }
    }

    pub fn capabilities(&self) -> Vec<&'static str> {
        match self {
            HostKind::Codex => vec!["quota", "ledger", "cdp_hud"],
            _ => Vec::new(),
        }
    }
}

#[cfg(windows)]
fn windows_powershell() -> PathBuf {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
}

#[cfg(any(windows, test))]
fn windows_process_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    path.strip_prefix(r"\\?\UNC\")
        .map(|rest| format!(r"\\{rest}"))
        .unwrap_or_else(|| path.strip_prefix(r"\\?\").unwrap_or(&path).to_string())
}

#[cfg(any(windows, test))]
fn windows_publisher_pattern(host: HostKind) -> Option<&'static str> {
    match host {
        HostKind::Codex => Some(r"^OpenAI(,? (Inc\.?|LLC))?$"),
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn parse_windows_listen_rows(raw: &str, port: u16) -> Option<Vec<(u32, String)>> {
    let rows: Vec<_> = raw
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                return None;
            }
            let (pid, address) = line.split_once('|')?;
            Some((
                pid.parse::<u32>().ok().filter(|pid| *pid > 0)?,
                format!("{address}:{port}"),
            ))
        })
        .collect();
    (!rows.is_empty()).then_some(rows)
}

fn resolve_real_file(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok().filter(|real| real.is_file())
}

fn install_root(binary: &Path) -> Option<PathBuf> {
    binary
        .ancestors()
        .find_map(|p| {
            let is_app = p
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"));
            if is_app {
                Some(p.to_path_buf())
            } else {
                None
            }
        })
        .or_else(|| binary.parent().map(|p| p.to_path_buf()))
}

fn comm_file_stem(comm: &str) -> &str {
    let name = Path::new(comm.trim())
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(comm.trim());
    name.strip_suffix(".exe")
        .or_else(|| name.strip_suffix(".EXE"))
        .unwrap_or(name)
}

/// 进程识别：完整路径、解析后的真实包、二进制名、包内 Helper。
fn comm_matches_host_binary(comm: &str, binary: &Path) -> bool {
    let comm = comm.trim();
    if comm.is_empty() {
        return false;
    }
    let comm_path = Path::new(comm);
    if comm_path.components().count() > 1 {
        if comm_path
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return false;
        }
        let real_comm = comm_path
            .canonicalize()
            .unwrap_or_else(|_| comm_path.to_owned());
        let real_binary = binary.canonicalize().unwrap_or_else(|_| binary.to_owned());
        // 已经有完整路径时，绝不再凭同名进程或另一个安装目录猜测归属。
        #[cfg(windows)]
        {
            let comm = windows_process_path(&real_comm)
                .replace('/', "\\")
                .to_lowercase();
            let binary = windows_process_path(&real_binary)
                .replace('/', "\\")
                .to_lowercase();
            return comm == binary
                || install_root(&real_binary).is_some_and(|root| {
                    let root = windows_process_path(&root)
                        .replace('/', "\\")
                        .to_lowercase();
                    comm.starts_with(&format!("{}\\", root.trim_end_matches('\\')))
                });
        }
        #[cfg(not(windows))]
        return real_comm == real_binary
            || install_root(&real_binary).is_some_and(|root| real_comm.starts_with(root));
    }

    let stem = comm_file_stem(comm).to_ascii_lowercase();
    let name = binary
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    !name.is_empty()
        && (stem == name
            || stem == format!("{name} helper")
            || stem.starts_with(&format!("{name} helper (")))
}

#[derive(Debug, Default)]
struct ProcessSnapshot {
    comms: String,
    by_pid: HashMap<u32, String>,
}

fn parse_process_snapshot(raw: &str) -> ProcessSnapshot {
    let mut snapshot = ProcessSnapshot::default();
    for line in raw.lines() {
        let line = line.trim();
        let pair = line.split_once('|').or_else(|| {
            line.find(char::is_whitespace)
                .map(|index| line.split_at(index))
        });
        let Some((pid, comm)) = pair else {
            continue;
        };
        let Some(pid) = pid.trim().parse::<u32>().ok().filter(|pid| *pid > 0) else {
            continue;
        };
        let comm = comm.trim();
        if !comm.is_empty() {
            snapshot.comms.push_str(comm);
            snapshot.comms.push('\n');
            snapshot.by_pid.insert(pid, comm.to_owned());
        }
    }
    snapshot
}

fn snapshot_processes(deadline: Instant) -> Result<ProcessSnapshot, String> {
    #[cfg(target_os = "macos")]
    let result = output_before(
        Command::new("/bin/ps").args(["-axww", "-o", "pid=,comm="]),
        deadline,
    );
    #[cfg(windows)]
    let result = {
        use std::os::windows::process::CommandExt;
        output_before(Command::new(windows_powershell())
            .creation_flags(0x08000000)
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $name = if ($_.Path) { $_.Path } else { $_.Name }; if ($name) { Write-Output ($_.Id.ToString() + '|' + $name) } }"]), deadline)
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let result: std::io::Result<std::process::Output> = {
        let _ = deadline;
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported platform",
        ))
    };
    match result {
        Ok(out) if out.status.success() => Ok(parse_process_snapshot(&String::from_utf8_lossy(
            &out.stdout,
        ))),
        result => Err(user_error(
            "暂时无法读取应用运行状态，请稍候再试",
            format!("{result:?}"),
        )),
    }
}

fn listing_contains_host(listing: &str, binary: &Path) -> bool {
    listing
        .lines()
        .any(|line| comm_matches_host_binary(line, binary))
}

/// GUI 是否仍在运行。只认 UI 主进程；包内残留的 language_server / sidecar 不算。
fn gui_main_running(snapshot: &ProcessSnapshot, binary: &Path) -> bool {
    !main_process_pids(snapshot, binary).is_empty()
}

fn listing_proves_host_owner(listing: &str, binary: &Path) -> bool {
    listing
        .lines()
        .any(|line| Path::new(line.trim()).is_absolute() && comm_matches_host_binary(line, binary))
}

/// Only the exact application executable is a main process. An Electron Helper,
/// language server, or sidecar inside the same bundle may outlive a normal quit.
fn main_process_matches(comm: &str, binary: &Path) -> bool {
    let comm = Path::new(comm.trim());
    if !comm.is_absolute()
        || comm
            .components()
            .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return false;
    }
    let comm = comm.canonicalize().unwrap_or_else(|_| comm.to_owned());
    let binary = binary.canonicalize().unwrap_or_else(|_| binary.to_owned());
    #[cfg(windows)]
    return windows_process_path(&comm).eq_ignore_ascii_case(&windows_process_path(&binary));
    #[cfg(not(windows))]
    return comm == binary;
}

fn main_process_pids(snapshot: &ProcessSnapshot, binary: &Path) -> HashSet<u32> {
    snapshot
        .by_pid
        .iter()
        .filter(|(_, comm)| main_process_matches(comm, binary))
        .map(|(pid, _)| *pid)
        .collect()
}

fn host_process_pids(snapshot: &ProcessSnapshot, binary: &Path) -> HashSet<u32> {
    snapshot
        .by_pid
        .iter()
        .filter(|(_, comm)| listing_proves_host_owner(comm, binary))
        .map(|(pid, _)| *pid)
        .collect()
}

fn original_main_processes_exited(snapshot: &ProcessSnapshot, original: &HashSet<u32>) -> bool {
    original
        .iter()
        .all(|pid| !snapshot.by_pid.contains_key(pid))
}

/// 探测已安装的官方二进制（符号链接安装解析到真实包）
pub fn find_installed_binary(host: HostKind) -> Option<PathBuf> {
    let snapshot = snapshot_processes(Instant::now() + Duration::from_secs(2)).ok();
    choose_installed_binary(installed_binaries(host), snapshot.as_ref())
}

fn installed_binaries(host: HostKind) -> Vec<PathBuf> {
    let mut seen = HashSet::new();
    candidate_host_binaries(host)
        .into_iter()
        .filter_map(|path| resolve_real_file(&path))
        .filter(|real| seen.insert(real.clone()))
        .collect()
}

fn choose_installed_binary(
    candidates: Vec<PathBuf>,
    snapshot: Option<&ProcessSnapshot>,
) -> Option<PathBuf> {
    if candidates.len() > 1 {
        if let Some(snapshot) = snapshot {
            let processes = &snapshot.comms;
            // 先按路径区分同时安装的多个版本，再兼容系统只给出进程名的情况。
            let paths = processes
                .lines()
                .filter(|line| Path::new(line.trim()).is_absolute())
                .collect::<Vec<_>>()
                .join("\n");
            for listing in [&paths, processes] {
                if let Some(running) = candidates
                    .iter()
                    .find(|p| listing_contains_host(listing, p))
                {
                    return Some(running.clone());
                }
            }
        }
    }
    candidates.into_iter().next()
}

#[cfg(any(target_os = "macos", test))]
fn macos_signature_requirement(host: HostKind, binary_path: &Path) -> Option<&'static str> {
    match host {
        HostKind::Codex
            if binary_path.ancestors().any(|path| {
                path.file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case("ChatGPT.app"))
            }) =>
        {
            Some(
                r#"=anchor apple generic and (identifier "com.openai.codex" or identifier "com.openai.chat") and certificate leaf[subject.OU] = "2DC432GLL2""#,
            )
        }
        HostKind::Codex => Some(
            r#"=anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2""#,
        ),
        _ => None,
    }
}

/// 校验宿主二进制系统代码签名（macOS `codesign` / Windows `Get-AuthenticodeSignature`）
pub fn verify_binary_signature(host: HostKind, binary_path: &Path) -> Result<(), String> {
    ensure_codex_host(host)?;
    let binary_path = resolve_real_file(binary_path)
        .ok_or_else(|| "找不到可用的应用文件，请检查应用是否已移动或卸载后再试".to_string())?;
    let binary_path = binary_path.as_path();

    #[cfg(target_os = "macos")]
    {
        // 定位外层 .app Bundle 执行 codesign 严格校验
        let verify_target = binary_path
            .ancestors()
            .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
            .unwrap_or(binary_path);
        let req = macos_signature_requirement(host, binary_path)
            .ok_or_else(|| "无法确认这是官方应用，请安装官方版本后再试".to_string())?;

        let mut verify = Command::new("/usr/bin/codesign");
        verify.args(["--verify", "--strict", "-R", req]);
        let status = output_before(
            verify.arg(verify_target),
            Instant::now() + Duration::from_secs(5),
        )
        .map_err(|e| user_error("暂时无法验证应用来源，请稍候再试", e))?;

        if !status.status.success() {
            let stderr = String::from_utf8_lossy(&status.stderr);
            return Err(user_error(
                "无法确认这是官方应用，请安装官方版本后再试",
                stderr.trim(),
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let escaped = windows_process_path(binary_path).replace('\'', "''");
        let publisher = windows_publisher_pattern(host)
            .ok_or_else(|| "无法确认这是官方应用，请安装官方版本后再试".to_string())?;
        let script = format!(
            "$sig = Get-AuthenticodeSignature -LiteralPath '{path}'; if ($sig.Status -ne 'Valid' -or $null -eq $sig.SignerCertificate) {{ exit 1 }}; $name = [string]$sig.SignerCertificate.GetNameInfo('SimpleName',$false); $subject = [string]$sig.SignerCertificate.Subject; if ($name -match '{pattern}' -and $subject -match ('CN=' + [regex]::Escape($name))) {{ exit 0 }} else {{ exit 1 }}",
            path = escaped,
            pattern = publisher
        );
        let output = output_before(
            Command::new(windows_powershell())
                .creation_flags(CREATE_NO_WINDOW)
                .args(["-NoProfile", "-NonInteractive", "-Command", &script]),
            Instant::now() + Duration::from_secs(5),
        )
        .map_err(|e| user_error("暂时无法验证应用来源，请稍候再试", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(user_error(
                "无法确认这是官方应用，请安装官方版本后再试",
                stderr.trim(),
            ));
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (host, binary_path);
        Err("当前系统暂不支持验证应用来源，请手动打开应用".into())
    }
}

/// 只读探测 Electron 宿主用户目录下的 `DevToolsActivePort` 回环端口（严禁写入宿主目录）
fn probe_devtools_loopback_port(
    host: HostKind,
    binary: &Path,
    deadline: Instant,
    snapshot: Option<&ProcessSnapshot>,
    previous_pids: &HashSet<u32>,
) -> Option<u16> {
    if !host.supports_electron_cdp() {
        return None;
    }
    let home = crate::paths::user_home_dir()?;
    probe_devtools_port_files(
        &devtools_port_files(host, binary, &home),
        deadline,
        |port, deadline| {
            loopback_tcp_port_is_listening_from_snapshot(
                port,
                binary,
                deadline,
                snapshot,
                previous_pids,
            )
        },
    )
}

fn devtools_port_files(host: HostKind, binary: &Path, home: &Path) -> Vec<PathBuf> {
    let mut port_files: Vec<PathBuf> = Vec::new();

    #[cfg(target_os = "macos")]
    {
        let app_support = home.join("Library").join("Application Support");
        if host == HostKind::Codex {
            let variant = binary
                .file_stem()
                .map(|s| s.to_owned())
                .unwrap_or_else(|| "ChatGPT".into());
            port_files.push(app_support.join(variant).join("DevToolsActivePort"));
            port_files.push(app_support.join("ChatGPT").join("DevToolsActivePort"));
            port_files.push(app_support.join("Codex").join("DevToolsActivePort"));
            port_files.push(
                app_support
                    .join("com.openai.codex")
                    .join("DevToolsActivePort"),
            );
            port_files.push(
                app_support
                    .join("com.openai.chat")
                    .join("DevToolsActivePort"),
            );
        }
    }

    #[cfg(target_os = "windows")]
    {
        let roaming = std::env::var("APPDATA")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        if host == HostKind::Codex {
            for name in ["ChatGPT", "Codex", "com.openai.codex", "com.openai.chat"] {
                port_files.push(roaming.join(name).join("DevToolsActivePort"));
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    let _ = binary;
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = (host, home);

    let mut seen = HashSet::new();
    port_files.retain(|path| seen.insert(path.clone()));
    port_files
}

fn probe_devtools_port_files(
    port_files: &[PathBuf],
    deadline: Instant,
    mut is_listening: impl FnMut(u16, Instant) -> bool,
) -> Option<u16> {
    let mut seen_ports = HashSet::new();
    for file in port_files {
        if Instant::now() >= deadline {
            break;
        }
        // 端口记录应是很小的普通文件，不追踪链接或读取管道等特殊文件。
        if !fs::symlink_metadata(file).is_ok_and(|meta| meta.is_file() && meta.len() <= 1024) {
            continue;
        }
        if let Ok(raw) = fs::read_to_string(file) {
            if let Some(port) = parse_devtools_port(&raw) {
                if seen_ports.insert(port)
                    && is_listening(port, deadline)
                    && Instant::now() < deadline
                {
                    return Some(port);
                }
            }
        }
    }
    None
}

fn parse_devtools_port(raw: &str) -> Option<u16> {
    let mut lines = raw.lines();
    let port = lines.next()?.trim().parse::<u16>().ok()?;
    let browser = lines.next()?.trim().strip_prefix("/devtools/browser/")?;
    (port != 0
        && !browser.is_empty()
        && browser
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-'))
    .then_some(port)
}

fn is_loopback_listen_name(name: &str, port: u16) -> bool {
    let name = name.trim();
    name == format!("127.0.0.1:{port}")
        || name == format!("[::1]:{port}")
        || name == format!("::1:{port}")
}

fn listener_process_matches(pid: u32, binary: &Path, deadline: Instant) -> bool {
    #[cfg(target_os = "macos")]
    let result = output_before(
        Command::new("/bin/ps").args(["-p", &pid.to_string(), "-ww", "-o", "comm="]),
        deadline,
    );
    #[cfg(windows)]
    let result = {
        use std::os::windows::process::CommandExt;
        output_before(
            Command::new(windows_powershell())
                .creation_flags(0x08000000)
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-Command",
                    &format!("[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); (Get-Process -Id {pid} -ErrorAction SilentlyContinue).Path"),
                ]),
            deadline,
        )
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let result: std::io::Result<std::process::Output> = {
        let _ = (pid, deadline);
        Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported platform",
        ))
    };
    result.is_ok_and(|out| {
        out.status.success()
            && listing_proves_host_owner(&String::from_utf8_lossy(&out.stdout), binary)
    })
}

#[cfg(any(target_os = "macos", test))]
fn parse_lsof_listeners(raw: &str) -> Option<Vec<(u32, String)>> {
    let mut pid = None;
    let mut listeners = Vec::new();
    for line in raw.lines() {
        if let Some(value) = line.strip_prefix('p') {
            pid = value.parse::<u32>().ok().filter(|pid| *pid > 0);
        } else if let Some(name) = line.strip_prefix('n') {
            listeners.push((pid?, name.to_owned()));
        }
    }
    (!listeners.is_empty()).then_some(listeners)
}

fn loopback_listener_pids(port: u16, deadline: Instant) -> Option<std::collections::HashSet<u32>> {
    if port == 0 {
        return None;
    }
    #[cfg(target_os = "macos")]
    let listeners = output_before(
        Command::new("/usr/sbin/lsof").args([
            "-nP",
            &format!("-iTCP:{port}"),
            "-sTCP:LISTEN",
            "-Fpn",
        ]),
        deadline,
    )
    .ok()
    .filter(|out| out.status.success())
    .and_then(|out| parse_lsof_listeners(&String::from_utf8_lossy(&out.stdout)));
    #[cfg(windows)]
    let listeners = {
        use std::os::windows::process::CommandExt;
        let script = format!(
            "Get-NetTCPConnection -State Listen -LocalPort {port} -ErrorAction SilentlyContinue | ForEach-Object {{ if ($_.OwningProcess -and $_.LocalAddress) {{ Write-Output ($_.OwningProcess.ToString() + '|' + $_.LocalAddress) }} }}"
        );
        output_before(
            Command::new(windows_powershell())
                .creation_flags(0x08000000)
                .args(["-NoProfile", "-NonInteractive", "-Command", &script]),
            deadline,
        )
        .ok()
        .and_then(|out| parse_windows_listen_rows(&String::from_utf8_lossy(&out.stdout), port))
    };
    #[cfg(not(any(target_os = "macos", windows)))]
    let listeners: Option<Vec<(u32, String)>> = None;
    let listeners = listeners?;
    if listeners.is_empty()
        || !listeners
            .iter()
            .all(|(_, name)| is_loopback_listen_name(name, port))
    {
        return None;
    }
    Some(listeners.into_iter().map(|(pid, _)| pid).collect())
}

fn loopback_tcp_connects(port: u16, deadline: Instant) -> bool {
    if port == 0 || Instant::now() >= deadline {
        return false;
    }
    for address in [
        std::net::SocketAddr::from(([127, 0, 0, 1], port)),
        std::net::SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
    ] {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return false;
        }
        if TcpStream::connect_timeout(&address, Duration::from_millis(200).min(remaining)).is_ok() {
            return Instant::now() < deadline;
        }
    }
    false
}

#[cfg(test)]
fn loopback_tcp_port_is_listening(port: u16, binary: &Path, deadline: Instant) -> bool {
    loopback_tcp_port_is_listening_from_snapshot(port, binary, deadline, None, &HashSet::new())
}

fn listener_owners_are_current(
    owners: &HashSet<u32>,
    previous_pids: &HashSet<u32>,
    mut matches_host: impl FnMut(u32) -> bool,
) -> bool {
    !owners.is_empty()
        && owners
            .iter()
            .all(|pid| !previous_pids.contains(pid) && matches_host(*pid))
}

fn loopback_tcp_port_is_listening_from_snapshot(
    port: u16,
    binary: &Path,
    deadline: Instant,
    snapshot: Option<&ProcessSnapshot>,
    previous_pids: &HashSet<u32>,
) -> bool {
    if Instant::now() >= deadline || !loopback_tcp_connects(port, deadline) {
        return false;
    }
    loopback_listener_pids(port, deadline).is_some_and(|owners| {
        listener_owners_are_current(&owners, previous_pids, |pid| match snapshot {
            Some(snapshot) => snapshot
                .by_pid
                .get(&pid)
                .is_some_and(|comm| listing_proves_host_owner(comm, binary)),
            None => listener_process_matches(pid, binary, deadline),
        }) && Instant::now() < deadline
    })
}

fn poll_until_port_ready(
    timeout: Duration,
    mut probe: impl FnMut(Instant) -> Option<u16>,
) -> Option<u16> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(port) = probe(deadline) {
            return (Instant::now() <= deadline).then_some(port);
        }
        thread::sleep(
            Duration::from_millis(250).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    None
}

fn wait_until_loopback_devtools_listening(
    host: HostKind,
    binary: &Path,
    timeout: Duration,
    previous_pids: &HashSet<u32>,
) -> Result<u16, String> {
    poll_until_port_ready(timeout, |deadline| probe_devtools_loopback_port(host, binary, deadline, None, previous_pids))
        .ok_or_else(|| format!("{} 已重新打开，但等待 {} 秒后，会话概览仍未就绪。请稍候刷新；若仍未连接，请确认应用已打开或更新到官方最新版本", host.restart_app_name(), timeout.as_secs()))
}

type SignatureEntry = (SystemTime, u64, Result<(), String>);
fn probe_signature(host: HostKind, path: &Path) -> Result<(), String> {
    static CACHE: OnceLock<Mutex<HashMap<(HostKind, PathBuf), SignatureEntry>>> = OnceLock::new();
    let cache = CACHE.get_or_init(Default::default);
    let key = (host, path.to_path_buf());
    let meta = fs::metadata(path)
        .map_err(|e| user_error("暂时无法读取应用文件，请检查应用是否已移动后再试", e))?;
    let modified = meta
        .modified()
        .map_err(|e| user_error("暂时无法读取应用文件信息，请稍候再试", e))?;
    if let Some((time, len, result)) = cache
        .lock()
        .map_err(|e| user_error("暂时无法验证应用来源，请重新打开 GPTBox 后再试", e))?
        .get(&key)
    {
        if *time == modified && *len == meta.len() {
            return result.clone();
        }
    }
    let result = verify_binary_signature(host, path);
    cache
        .lock()
        .map_err(|e| user_error("暂时无法验证应用来源，请重新打开 GPTBox 后再试", e))?
        .insert(key, (modified, meta.len(), result.clone()));
    result
}

fn probe_single_host(
    host: HostKind,
    binary: Option<PathBuf>,
    processes: &Result<ProcessSnapshot, String>,
) -> HostGuardStatus {
    let installed = binary.is_some();
    let (signature_verified, mut last_error) = match binary.as_ref() {
        Some(bin) => match probe_signature(host, bin) {
            Ok(()) => (true, None),
            Err(err) => (false, Some(err)),
        },
        None => (false, None),
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    let running = binary.as_ref().is_some_and(|bin| match processes {
        Ok(snapshot) => gui_main_running(snapshot, bin),
        Err(err) => {
            last_error.get_or_insert_with(|| err.clone());
            false
        }
    });
    let devtools_port = binary
        .as_ref()
        .filter(|_| running && signature_verified)
        .and_then(|bin| {
            probe_devtools_loopback_port(
                host,
                bin,
                deadline,
                processes.as_ref().ok(),
                &HashSet::new(),
            )
        });
    let needs_safe_restart_for_cdp =
        host.supports_electron_cdp() && running && signature_verified && devtools_port.is_none();
    if needs_safe_restart_for_cdp && last_error.is_none() {
        last_error = Some(format!(
            "如需连接应用内会话概览，请先保存 {} 中的工作，再点击“重新打开”并确认",
            host.restart_app_name()
        ));
    }

    let native_home_hash = resolve_host_native_home(host)
        .as_ref()
        .map(|p| compute_native_home_hash(p));

    HostGuardStatus {
        host,
        installed,
        running,
        cdp_connected: false, // Only the sidecar can attest to an established isolated-world session.
        needs_safe_restart_for_cdp,
        capabilities: host.capabilities(),
        resolved_binary: binary.map(|b| b.to_string_lossy().into_owned()),
        native_home_hash,
        cdp_loopback_port: devtools_port,
        signature_verified,
        last_error,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SafeQuitObservation {
    elapsed: Duration,
    ui_main_running: bool,
    quit_requests_sent: u8,
}

/// 安全重启只推动 UI 主进程退出。没有 ForceKill：到点只能放弃。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SafeQuitAction {
    RequestGracefulQuit,
    ActivateAndRequestQuitAgain,
    WaitForUiMain { poll: Duration },
    UiMainExited { settle: Duration },
    AbortWithoutForceKill,
}

fn safe_quit_action(obs: SafeQuitObservation) -> SafeQuitAction {
    if !obs.ui_main_running {
        let settle = if obs.quit_requests_sent == 0 {
            Duration::ZERO
        } else {
            SAFE_QUIT_SETTLE
        };
        return SafeQuitAction::UiMainExited { settle };
    }
    if obs.quit_requests_sent == 0 {
        return SafeQuitAction::RequestGracefulQuit;
    }
    if obs.elapsed >= SAFE_QUIT_DEADLINE {
        return SafeQuitAction::AbortWithoutForceKill;
    }
    if obs.quit_requests_sent == 1 && obs.elapsed >= SAFE_QUIT_ACTIVATE_AFTER {
        return SafeQuitAction::ActivateAndRequestQuitAgain;
    }
    SafeQuitAction::WaitForUiMain {
        poll: SAFE_QUIT_POLL,
    }
}

fn escape_applescript(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

fn host_app_bundle(binary: &Path) -> Result<&Path, String> {
    binary
        .ancestors()
        .find(|path| path.extension().is_some_and(|ext| ext == "app"))
        .ok_or_else(|| "找不到完整的应用安装目录，请重新安装官方版本后再试".to_string())
}

fn macos_quit_script(bundle: &Path) -> String {
    let app_name = escape_applescript(&bundle.to_string_lossy());
    format!(
        "if application \"{app_name}\" is running then\n tell application \"{app_name}\" to quit\nend if"
    )
}

fn macos_activate_and_quit_script(bundle: &Path) -> String {
    let app_name = escape_applescript(&bundle.to_string_lossy());
    format!(
        "if application \"{app_name}\" is running then\n tell application \"{app_name}\" to activate\n tell application \"{app_name}\" to quit\nend if"
    )
}

#[cfg(any(windows, test))]
fn windows_owner_list(pids: &HashSet<u32>) -> String {
    let mut ids: Vec<u32> = pids.iter().copied().collect();
    ids.sort_unstable();
    ids.into_iter()
        .map(|pid| pid.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

#[cfg(any(windows, test))]
fn windows_window_script(pids: &HashSet<u32>, foreground: bool) -> String {
    let owners = windows_owner_list(pids);
    let imports = if foreground {
        r#"[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindow callback, IntPtr state);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);"#
    } else {
        r#"[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindow callback, IntPtr state);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wparam, IntPtr lparam);"#
    };
    let action = if foreground {
        "[void][GPTBoxWindows]::ShowWindow($window, 9); [void][GPTBoxWindows]::SetForegroundWindow($window); [void][GPTBoxWindows]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)"
    } else {
        "[void][GPTBoxWindows]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)"
    };
    format!(
        r#"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GPTBoxWindows {{
    public delegate bool EnumWindow(IntPtr hwnd, IntPtr state);
    {imports}
}}
'@
$owners = @({owners});
[GPTBoxWindows]::EnumWindows({{ param($window, $state)
    [uint32]$ownerId = 0;
    [void][GPTBoxWindows]::GetWindowThreadProcessId($window, [ref]$ownerId);
    if ($owners -contains $ownerId) {{ {action} }}
    return $true;
}}, [IntPtr]::Zero) | Out-Null
"#
    )
}

fn run_host_command(command: &mut Command, deadline: Instant) -> Result<(), String> {
    let output = output_before(command, deadline)
        .map_err(|err| user_error("应用尚未完成退出，请先保存工作并手动退出后再试", err))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(user_error(
            "应用未能正常退出，请先保存工作并手动退出后再试",
            String::from_utf8_lossy(&output.stderr),
        ))
    }
}

fn send_graceful_quit(
    binary: &Path,
    main_pids: &HashSet<u32>,
    deadline: Instant,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = main_pids;
        let script = macos_quit_script(host_app_bundle(binary)?);
        let mut command = Command::new("/usr/bin/osascript");
        command.args(["-e", &script]);
        return run_host_command(&mut command, deadline);
    }
    #[cfg(windows)]
    {
        let _ = binary;
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = windows_window_script(main_pids, false);
        let mut command = Command::new(windows_powershell());
        command
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        return run_host_command(&mut command, deadline);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (binary, main_pids, deadline);
        Ok(())
    }
}

fn activate_and_quit_again(
    binary: &Path,
    main_pids: &HashSet<u32>,
    deadline: Instant,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = main_pids;
        let script = macos_activate_and_quit_script(host_app_bundle(binary)?);
        let mut command = Command::new("/usr/bin/osascript");
        command.args(["-e", &script]);
        return run_host_command(&mut command, deadline);
    }
    #[cfg(windows)]
    {
        let _ = binary;
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let script = windows_window_script(main_pids, true);
        let mut command = Command::new(windows_powershell());
        command
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command", &script]);
        return run_host_command(&mut command, deadline);
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (binary, main_pids, deadline);
        Ok(())
    }
}

fn ui_main_still_running(
    original_main: &HashSet<u32>,
    deadline: Instant,
    elapsed: Duration,
) -> Result<bool, String> {
    let probe_deadline = if Instant::now() >= deadline {
        Instant::now() + Duration::from_millis(400)
    } else {
        deadline
    };
    match snapshot_processes(probe_deadline) {
        Ok(snapshot) => Ok(!original_main_processes_exited(&snapshot, original_main)),
        Err(_) if elapsed >= SAFE_QUIT_DEADLINE => Ok(true),
        Err(err) => Err(err),
    }
}

/// 请求宿主优雅退出并等待 UI 主进程结束。
/// 只等 UI 主进程；脱管的 language_server、sidecar 与 chrome_crashpad_handler 都不算未退出。
/// 2 秒仍在则把宿主调到前台再退出一次，让未保存确认框可见。满 15 秒放弃，不发 SIGKILL。
fn request_graceful_quit_and_wait(binary: &Path) -> Result<HashSet<u32>, String> {
    let started = Instant::now();
    let deadline = started + SAFE_QUIT_DEADLINE;
    let original = snapshot_processes(deadline)?;
    let original_main = main_process_pids(&original, binary);
    let previous_pids = host_process_pids(&original, binary);
    let mut quit_requests_sent = 0u8;

    loop {
        let elapsed = started.elapsed();
        let ui_main_running = if quit_requests_sent == 0 {
            !original_main.is_empty()
        } else {
            ui_main_still_running(&original_main, deadline, elapsed)?
        };
        match safe_quit_action(SafeQuitObservation {
            elapsed,
            ui_main_running,
            quit_requests_sent,
        }) {
            SafeQuitAction::RequestGracefulQuit => {
                send_graceful_quit(binary, &original_main, deadline)?;
                quit_requests_sent = quit_requests_sent.saturating_add(1);
            }
            SafeQuitAction::ActivateAndRequestQuitAgain => {
                activate_and_quit_again(binary, &original_main, deadline)?;
                quit_requests_sent = quit_requests_sent.saturating_add(1);
            }
            SafeQuitAction::WaitForUiMain { poll } => {
                let rest = deadline.saturating_duration_since(Instant::now());
                thread::sleep(poll.min(rest));
            }
            SafeQuitAction::UiMainExited { settle } => {
                if !settle.is_zero() {
                    thread::sleep(settle);
                }
                return Ok(previous_pids);
            }
            SafeQuitAction::AbortWithoutForceKill => {
                return Err(format!(
                    "应用在 {} 秒内仍未退出，已放弃重新打开，没有强制结束应用。请先保存工作，并处理窗口里的确认后再试",
                    SAFE_QUIT_DEADLINE.as_secs()
                ));
            }
        }
    }
}

/// 以 `--remote-debugging-port=0` 重新拉起通过签名校验的 Electron 宿主
fn relaunch_electron_host_with_cdp(binary_path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let app_bundle = binary_path
            .ancestors()
            .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
            .ok_or_else(|| "找不到完整的应用安装目录，请重新安装官方版本后再试".to_string())?;

        let status = output_before(
            Command::new("/usr/bin/open")
                .arg("-a")
                .arg(app_bundle)
                .args([
                    "--args",
                    "--remote-debugging-address=127.0.0.1",
                    "--remote-debugging-port=0",
                ]),
            Instant::now() + Duration::from_secs(5),
        )
        .map_err(|e| user_error("应用已退出，但暂时无法重新打开，请手动打开应用后再试", e))?;

        if !status.status.success() {
            return Err(user_error(
                "应用已退出，但暂时无法重新打开，请手动打开应用后再试",
                String::from_utf8_lossy(&status.stderr),
            ));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        Command::new(binary_path)
            .creation_flags(DETACHED_PROCESS)
            .args([
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
            ])
            .spawn()
            .map_err(|e| user_error("应用已退出，但暂时无法重新打开，请手动打开应用后再试", e))?;
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Command::new(binary_path)
            .args([
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0",
            ])
            .spawn()
            .map_err(|e| user_error("暂时无法重新打开应用，请手动打开后再试", e))?;
        Ok(())
    }
}

// Only simultaneous status reads share work. Never authorize open or restart
// from a UI probe, or reuse a completed scan for the next refresh.
type DisplayProbe = Arc<OnceLock<Vec<HostGuardStatus>>>;
struct DisplayProbes(Mutex<Option<DisplayProbe>>);
static DISPLAY_PROBES: DisplayProbes = DisplayProbes(Mutex::new(None));

impl DisplayProbes {
    fn join(&self) -> DisplayProbe {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(probe) = slot.as_ref() {
            if probe.get().is_none() {
                return Arc::clone(probe);
            }
        }
        let next = Arc::new(OnceLock::new());
        *slot = Some(Arc::clone(&next));
        next
    }

    fn invalidate(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

fn display_statuses(
    installed: impl Fn(HostKind) -> Vec<PathBuf>,
    snapshot: impl FnOnce() -> Result<ProcessSnapshot, String>,
) -> Vec<HostGuardStatus> {
    let hosts = SUPPORTED_HOSTS.map(|host| (host, installed(host)));
    // On Windows even an empty process listing would launch PowerShell.
    let processes = if hosts.iter().any(|(_, binaries)| !binaries.is_empty()) {
        snapshot()
    } else {
        Ok(ProcessSnapshot::default())
    };
    hosts
        .into_iter()
        .map(|(host, candidates)| {
            let binary = choose_installed_binary(candidates, processes.as_ref().ok());
            probe_single_host(host, binary, &processes)
        })
        .collect()
}

#[tauri::command]
pub async fn probe_all_hosts() -> Result<Vec<HostGuardStatus>, String> {
    let probe = DISPLAY_PROBES.join();
    tauri::async_runtime::spawn_blocking(move || {
        probe
            .get_or_init(|| {
                display_statuses(installed_binaries, || {
                    snapshot_processes(Instant::now() + Duration::from_secs(3))
                })
            })
            .clone()
    })
    .await
    .map_err(|e| user_error("应用状态暂时没有更新，请稍候刷新", e))
}

#[tauri::command]
pub async fn safe_restart_host_for_cdp(
    request: SafeRestartRequest,
) -> Result<SafeRestartReceipt, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = restart_confirmed_host(request);
        DISPLAY_PROBES.invalidate();
        result
    })
    .await
    .map_err(|e| user_error("重新打开应用的操作中断，请检查应用状态后再试", e))?
}

fn restart_confirmed_host(request: SafeRestartRequest) -> Result<SafeRestartReceipt, String> {
    ensure_codex_host(request.host)?;

    if !request.user_confirmed {
        return Err(
            "请先保存 ChatGPT 中的工作，再点击确认重新打开；GPTBox 会等你确认后再继续".to_string(),
        );
    }

    if !request.host.supports_electron_cdp() {
        return Err(format!(
            "GPTBox 仅支持 ChatGPT 桌面端，暂不支持操作 {}",
            request.host.display_name()
        ));
    }

    let _restart = DESKTOP_OPEN_LOCK
        .try_lock()
        .map_err(|_| "已有应用正在重新打开，请等它完成后再试".to_string())?;
    let binary = find_installed_binary(request.host).ok_or_else(|| {
        format!(
            "尚未找到 {}，请先安装官方桌面应用后再试",
            request.host.restart_app_name()
        )
    })?;

    verify_binary_signature(request.host, &binary)?;
    let mut previous_pids = request_graceful_quit_and_wait(&binary)?;
    // 退出期间可能发生自动更新，重新核验实际要打开的文件。
    verify_binary_signature(request.host, &binary)?;
    // A lingering helper may have spawned another child while the main app was
    // quitting. Neither can count as the new launch's debugging listener.
    previous_pids.extend(host_process_pids(
        &snapshot_processes(Instant::now() + Duration::from_secs(3))?,
        &binary,
    ));
    relaunch_electron_host_with_cdp(&binary)?;
    wait_until_loopback_devtools_listening(
        request.host,
        &binary,
        SAFE_RESTART_CDP_WAIT,
        &previous_pids,
    )?;

    Ok(SafeRestartReceipt {
        host: request.host,
        graceful_exit_completed: true,
        relaunched_with_loopback_cdp: true,
        binary_path: binary.to_string_lossy().into_owned(),
        message: format!(
            "{} 已重新打开，GPTBox 正在连接应用内会话概览，请稍候查看应用内的显示",
            binary
                .file_stem()
                .and_then(|name| name.to_str())
                .unwrap_or(request.host.restart_app_name())
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn windows_display_skips_process_command_without_installed_hosts() {
        let statuses = display_statuses(|_| vec![], || panic!("unexpected process scan"));
        assert_eq!(statuses.len(), SUPPORTED_HOSTS.len());
        for status in statuses {
            assert!(!status.installed && !status.running && !status.signature_verified);
            assert!(status.last_error.is_none() && status.cdp_loopback_port.is_none());
            assert!(!status.needs_safe_restart_for_cdp && !status.cdp_connected);
        }
    }

    #[test]
    fn windows_display_prefers_running_path_and_never_trusts_a_missing_binary() {
        let scratch = Scratch::new();
        let idle = scratch.0.join("first/ChatGPT.exe");
        let active = scratch.0.join("second/ChatGPT.exe");
        let statuses = display_statuses(
            |_| vec![idle.clone(), active.clone()],
            || Ok(parse_process_snapshot(&format!("234|{}", active.display()))),
        );
        let status = &statuses[0];
        assert_eq!(status.resolved_binary.as_deref(), active.to_str());
        assert!(status.installed && status.running);
        assert!(status.last_error.is_some() && !status.signature_verified);
        assert!(status.cdp_loopback_port.is_none() && !status.needs_safe_restart_for_cdp);
    }

    #[test]
    fn windows_display_shares_only_overlapping_reads_and_invalidates_on_launch() {
        let probes = DisplayProbes(Mutex::new(None));
        let first = probes.join();
        let tray = probes.join();
        assert!(Arc::ptr_eq(&first, &tray));
        first.get_or_init(Vec::new);
        tray.get_or_init(|| panic!("second process scan"));
        let next = probes.join();
        assert!(!Arc::ptr_eq(&first, &next));
        probes.invalidate();
        let after_launch = probes.join();
        assert!(!Arc::ptr_eq(&next, &after_launch));
        next.get_or_init(Vec::new);
        assert!(Arc::ptr_eq(&after_launch, &probes.join()));
    }

    #[test]
    fn desktop_launch_arguments_cover_all_hosts_and_running_states() {
        for (host, name) in [
            (HostKind::Antigravity, "Antigravity"),
            (HostKind::Codex, "ChatGPT"),
            (HostKind::CursorGrok, "Cursor"),
            (HostKind::Gemini, "Gemini"),
        ] {
            let binary = PathBuf::from(format!("/Applications/{name}.app/Contents/MacOS/{name}"));
            for running in [false, true] {
                let args = macos_desktop_open_args(host, &binary, running).unwrap();
                let mut expected = vec!["-a".to_string(), format!("/Applications/{name}.app")];
                if !running && host.supports_electron_cdp() {
                    expected.extend([
                        "--args".to_string(),
                        "--remote-debugging-address=127.0.0.1".to_string(),
                        "--remote-debugging-port=0".to_string(),
                    ]);
                }
                assert_eq!(
                    args,
                    expected
                        .iter()
                        .map(std::ffi::OsString::from)
                        .collect::<Vec<_>>()
                );
                assert!(!args.contains(&std::ffi::OsString::from("-n")));
            }
        }
        assert!(
            macos_desktop_open_args(HostKind::Codex, Path::new("/tmp/ChatGPT"), false).is_err()
        );
        let spaced = Path::new("/Users/A Person/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        assert_eq!(
            macos_desktop_open_args(HostKind::Codex, spaced, true).unwrap()[1],
            "/Users/A Person/Applications/ChatGPT.app"
        );
    }

    #[test]
    fn desktop_selection_requires_the_named_app_and_prefers_its_running_copy() {
        let codex = PathBuf::from("/Applications/Codex.app/Contents/MacOS/Codex");
        let chat = PathBuf::from("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        let user_chat =
            PathBuf::from("/Users/Test/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        let candidates = vec![codex.clone(), chat.clone(), user_chat.clone()];
        let snapshot = parse_process_snapshot(&format!("20 {}", user_chat.display()));
        assert_eq!(
            resolve_desktop_binary(HostKind::Codex, &candidates, &snapshot, |p| Some(
                p.to_owned()
            ))
            .unwrap(),
            user_chat
        );
        assert_eq!(
            resolve_desktop_binary(
                HostKind::Codex,
                &candidates,
                &ProcessSnapshot::default(),
                |p| Some(p.to_owned())
            )
            .unwrap(),
            chat
        );
        assert!(
            resolve_desktop_binary(HostKind::Codex, &[codex], &snapshot, |p| Some(p.to_owned()))
                .is_err()
        );
        for (host, name) in [
            (HostKind::Antigravity, "Antigravity"),
            (HostKind::Codex, "ChatGPT"),
            (HostKind::CursorGrok, "Cursor"),
            (HostKind::Gemini, "Gemini"),
        ] {
            let error = resolve_desktop_binary(host, &[], &snapshot, |_| None).unwrap_err();
            assert!(error.contains(name));
            assert!(error.contains("未在常见应用目录找到"));
        }
        assert!(resolve_desktop_binary(HostKind::Codex, &candidates, &snapshot, |_| None).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn gemini_candidates_include_system_and_user_applications() {
        let candidates = candidate_host_binaries(HostKind::Gemini);
        assert!(candidates.contains(&PathBuf::from(
            "/Applications/Gemini.app/Contents/MacOS/Gemini"
        )));
        if let Some(home) = crate::paths::user_home_dir() {
            assert!(
                candidates.contains(&home.join("Applications/Gemini.app/Contents/MacOS/Gemini"))
            );
        }
    }

    #[test]
    fn windows_launch_filters_chatgpt_and_activation_only_uses_existing_pids() {
        assert!(is_desktop_candidate(
            HostKind::Codex,
            Path::new("C:/Program Files/ChatGPT/ChatGPT.exe")
        ));
        assert!(!is_desktop_candidate(
            HostKind::Codex,
            Path::new("C:/Program Files/Codex/Codex.exe")
        ));
        let script = windows_desktop_activate_script(&HashSet::from([32, 14]));
        assert!(script.contains("@(14,32)"));
        assert!(script.contains("AppActivate"));
        assert!(!script.contains("Start-Process"));
        assert!(desktop_debug_args(HostKind::Gemini, false).is_empty());
        assert!(desktop_debug_args(HostKind::CursorGrok, true).is_empty());
        assert!(
            desktop_debug_args(HostKind::CursorGrok, false).is_empty(),
            "opening Cursor must not enable a loopback debug port"
        );
        assert_eq!(
            desktop_debug_args(HostKind::Codex, false),
            [
                "--remote-debugging-address=127.0.0.1",
                "--remote-debugging-port=0"
            ]
        );
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let nonce = SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            // Concurrent tests can observe the same system-clock tick.
            use std::sync::atomic::{AtomicUsize, Ordering};
            static SEQUENCE: AtomicUsize = AtomicUsize::new(0);
            let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("gptbox-guard-{}-{nonce}-{seq}", std::process::id()));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn restart_and_open_reject_non_codex_hosts_and_require_confirmation() {
        assert_eq!(SUPPORTED_HOSTS, [HostKind::Codex]);
        assert!(ensure_codex_host(HostKind::Codex).is_ok());
        for unsupported in [
            HostKind::Antigravity,
            HostKind::Gemini,
            HostKind::CursorGrok,
        ] {
            let open_err = open_installed_desktop_host(unsupported).unwrap_err();
            assert!(open_err.contains("GPTBox 仅支持 ChatGPT"), "{open_err}");
            assert!(open_err.contains(unsupported.display_name()), "{open_err}");
            for confirmed in [false, true] {
                let restart_err = restart_confirmed_host(SafeRestartRequest {
                    host: unsupported,
                    user_confirmed: confirmed,
                })
                .unwrap_err();
                assert!(
                    restart_err.contains("GPTBox 仅支持 ChatGPT"),
                    "{restart_err}"
                );
            }
        }
        let unconfirmed = restart_confirmed_host(SafeRestartRequest {
            host: HostKind::Codex,
            user_confirmed: false,
        })
        .unwrap_err();
        assert!(unconfirmed.contains("GPTBox 会等你确认后再继续"));
    }

    #[test]
    fn only_codex_exposes_opt_in_cdp_support_in_gptbox() {
        assert!(HostKind::Codex.supports_electron_cdp());
        assert_eq!(
            HostKind::Codex.capabilities(),
            vec!["quota", "ledger", "cdp_hud"]
        );
        for host in [
            HostKind::Antigravity,
            HostKind::Gemini,
            HostKind::CursorGrok,
        ] {
            assert!(
                !host.supports_electron_cdp(),
                "{host:?} must not open a loopback debug port in GPTBox"
            );
            assert!(host.capabilities().is_empty());
        }
    }

    #[test]
    fn leftover_language_server_or_sidecar_is_not_a_running_gui() {
        let binary = Path::new("/Applications/Cursor.app/Contents/MacOS/Cursor");
        let leftover = parse_process_snapshot(concat!(
            "43 /Applications/Cursor.app/Contents/Resources/app/extensions/cursor/bin/language_server\n",
            "44 /Applications/Cursor.app/Contents/Resources/app/bin/sidecar\n",
        ));
        assert!(
            listing_contains_host(&leftover.comms, binary),
            "bundle helpers still identify the install"
        );
        assert!(
            !gui_main_running(&leftover, binary),
            "a leftover language_server or sidecar is not the GUI"
        );
        let with_gui = parse_process_snapshot(concat!(
            "41 /Applications/Cursor.app/Contents/MacOS/Cursor\n",
            "43 /Applications/Cursor.app/Contents/Resources/app/extensions/cursor/bin/language_server\n",
        ));
        assert!(gui_main_running(&with_gui, binary));
    }

    #[test]
    fn electron_signatures_pin_openai_team_and_reject_other_hosts() {
        assert_eq!(
            macos_signature_requirement(
                HostKind::Codex,
                Path::new("/Applications/Codex.app/Contents/MacOS/Codex")
            ),
            Some(
                "=anchor apple generic and identifier \"com.openai.codex\" and certificate leaf[subject.OU] = \"2DC432GLL2\""
            )
        );
        for unsupported in [
            HostKind::Antigravity,
            HostKind::CursorGrok,
            HostKind::Gemini,
        ] {
            assert_eq!(
                macos_signature_requirement(
                    unsupported,
                    Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")
                ),
                None
            );
        }
    }

    #[test]
    fn chatgpt_accepts_both_official_identifiers_under_the_same_team() {
        let chat = macos_signature_requirement(
            HostKind::Codex,
            Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
        )
        .unwrap();
        assert_eq!(
            chat,
            "=anchor apple generic and (identifier \"com.openai.codex\" or identifier \"com.openai.chat\") and certificate leaf[subject.OU] = \"2DC432GLL2\""
        );
        let codex = macos_signature_requirement(
            HostKind::Codex,
            Path::new("/Applications/Codex.app/Contents/MacOS/Codex"),
        )
        .unwrap();
        assert!(codex.contains("identifier \"com.openai.codex\""));
        assert!(!codex.contains("com.openai.chat"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn graceful_exit_waits_for_original_main_pids_without_waiting_for_helpers() {
        let binary = Path::new("/Applications/Antigravity.app/Contents/MacOS/Electron");
        let before = parse_process_snapshot(concat!(
            "41 /Applications/Antigravity.app/Contents/MacOS/Electron\n",
            "42 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper\n",
            "43 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm\n",
            "44 /Applications/Other.app/Contents/MacOS/Electron\n",
            "45 Electron\n",
            "48 /Applications/Antigravity.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler\n",
        ));
        let original_main = main_process_pids(&before, binary);
        assert_eq!(original_main, [41].into_iter().collect());
        assert!(!original_main.contains(&43), "language_server is not a UI main process");
        assert!(!original_main.contains(&48), "crashpad is not a UI main process");
        assert_eq!(
            host_process_pids(&before, binary),
            [41, 42, 43, 48].into_iter().collect()
        );
        assert!(!original_main_processes_exited(&before, &original_main));
        let after = parse_process_snapshot(concat!(
            "42 /Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper\n",
            "43 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm\n",
            "46 /Applications/Antigravity.app/Contents/MacOS/Electron\n",
            "48 /Applications/Antigravity.app/Contents/Frameworks/Electron Framework.framework/Helpers/chrome_crashpad_handler\n",
        ));
        assert!(original_main_processes_exited(&after, &original_main));
        assert!(main_process_pids(&after, binary).contains(&46));
        assert!(!main_process_pids(&after, binary).contains(&48));
    }

    #[test]
    fn safe_restart_activates_after_two_seconds_and_aborts_at_fifteen_without_force_kill() {
        assert_eq!(SAFE_QUIT_ACTIVATE_AFTER, Duration::from_secs(2));
        assert_eq!(SAFE_QUIT_DEADLINE, Duration::from_secs(15));
        assert_eq!(SAFE_QUIT_POLL, Duration::from_millis(150));
        assert_eq!(SAFE_QUIT_SETTLE, Duration::from_millis(300));

        let at = |elapsed_ms, running, sent| SafeQuitObservation {
            elapsed: Duration::from_millis(elapsed_ms),
            ui_main_running: running,
            quit_requests_sent: sent,
        };
        assert_eq!(
            safe_quit_action(at(0, true, 0)),
            SafeQuitAction::RequestGracefulQuit
        );
        assert_eq!(
            safe_quit_action(at(1_999, true, 1)),
            SafeQuitAction::WaitForUiMain {
                poll: Duration::from_millis(150)
            }
        );
        assert_eq!(
            safe_quit_action(at(2_000, true, 1)),
            SafeQuitAction::ActivateAndRequestQuitAgain
        );
        assert_eq!(
            safe_quit_action(at(2_000, true, 2)),
            SafeQuitAction::WaitForUiMain {
                poll: Duration::from_millis(150)
            }
        );
        assert_eq!(
            safe_quit_action(at(500, false, 1)),
            SafeQuitAction::UiMainExited {
                settle: Duration::from_millis(300)
            }
        );
        assert_eq!(
            safe_quit_action(at(0, false, 0)),
            SafeQuitAction::UiMainExited {
                settle: Duration::ZERO
            }
        );
        assert_eq!(
            safe_quit_action(at(15_000, true, 1)),
            SafeQuitAction::AbortWithoutForceKill
        );
        assert_eq!(
            safe_quit_action(at(15_000, true, 2)),
            SafeQuitAction::AbortWithoutForceKill
        );
        assert_eq!(
            safe_quit_action(at(15_000, false, 2)),
            SafeQuitAction::UiMainExited {
                settle: Duration::from_millis(300)
            }
        );

        let quit = macos_quit_script(Path::new("/Applications/Codex.app"));
        let second = macos_activate_and_quit_script(Path::new("/Applications/Codex.app"));
        assert!(quit.contains("to quit"));
        assert!(!quit.contains("activate"));
        let activate_at = second.find("to activate").expect("second quit brings the app forward");
        let quit_at = second.find("to quit").expect("second quit is still graceful");
        assert!(activate_at < quit_at);
        let pids = [7u32, 42].into_iter().collect();
        let close = windows_window_script(&pids, false);
        let foreground = windows_window_script(&pids, true);
        assert!(close.contains("0x0010"));
        assert!(!close.contains("SetForegroundWindow"));
        assert!(foreground.contains("SetForegroundWindow"));
        assert!(foreground.contains("0x0010"));
        assert!(close.contains("@(7,42)"));
        for script in [quit, second, close, foreground] {
            let lower = script.to_ascii_lowercase();
            assert!(!lower.contains("sigkill"), "{script}");
            assert!(!lower.contains("taskkill"), "{script}");
            assert!(!lower.contains("killall"), "{script}");
            assert!(!script.contains("forceTerminate"), "{script}");
            assert!(!script.contains("Stop-Process"), "{script}");
        }
    }

    #[test]
    fn readiness_rejects_previous_helpers_and_every_unrelated_listener_owner() {
        let previous_pids = [41, 42, 43].into_iter().collect();
        assert!(!listener_owners_are_current(
            &[42].into_iter().collect(),
            &previous_pids,
            |_| true,
        ));
        assert!(!listener_owners_are_current(
            &[42, 50].into_iter().collect(),
            &previous_pids,
            |_| true,
        ));
        assert!(!listener_owners_are_current(
            &[50, 99].into_iter().collect(),
            &previous_pids,
            |pid| pid == 50,
        ));
        assert!(!listener_owners_are_current(
            &HashSet::new(),
            &previous_pids,
            |_| true,
        ));
        assert!(listener_owners_are_current(
            &[50].into_iter().collect(),
            &previous_pids,
            |pid| pid == 50,
        ));
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn a_live_port_with_a_stale_record_cannot_prove_a_new_launch() {
        let scratch = Scratch::new();
        let record = scratch.0.join("DevToolsActivePort");
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        fs::write(&record, format!("{port}\n/devtools/browser/old-helper\n")).unwrap();
        let binary = std::env::current_exe().unwrap();
        let pid = std::process::id();
        let snapshot = parse_process_snapshot(&format!("{pid}|{}", binary.display()));
        let previous = [pid].into_iter().collect();
        assert_eq!(
            probe_devtools_port_files(
                &[record],
                Instant::now() + Duration::from_secs(4),
                |port, deadline| loopback_tcp_port_is_listening_from_snapshot(
                    port,
                    &binary,
                    deadline,
                    Some(&snapshot),
                    &previous,
                ),
            ),
            None
        );
        assert!(loopback_tcp_port_is_listening_from_snapshot(
            port,
            &binary,
            Instant::now() + Duration::from_secs(4),
            Some(&snapshot),
            &HashSet::new(),
        ));
        assert!(!loopback_tcp_connects(port, Instant::now()));
    }

    #[test]
    fn one_process_snapshot_preserves_pid_ownership_and_paths_with_spaces() {
        let snapshot = parse_process_snapshot("  123 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT\n456|C:\\Program Files\\Cursor\\Cursor.exe\ninvalid\n0|bogus\n");
        assert_eq!(snapshot.by_pid.len(), 2);
        assert_eq!(
            snapshot.by_pid.get(&456).unwrap(),
            r"C:\Program Files\Cursor\Cursor.exe"
        );
        assert!(listing_contains_host(
            &snapshot.comms,
            Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT")
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn codex_port_file_candidates_are_unique() {
        let files = devtools_port_files(
            HostKind::Codex,
            Path::new("/Applications/Codex.app/Contents/MacOS/Codex"),
            Path::new("/Users/fixture"),
        );
        assert_eq!(files.len(), files.iter().collect::<HashSet<_>>().len());
    }

    #[test]
    fn windows_signatures_pin_openai_publisher_only() {
        assert_eq!(
            windows_publisher_pattern(HostKind::Codex),
            Some(r"^OpenAI(,? (Inc\.?|LLC))?$")
        );
        for unsupported in [
            HostKind::Antigravity,
            HostKind::CursorGrok,
            HostKind::Gemini,
        ] {
            assert!(windows_publisher_pattern(unsupported).is_none());
        }
    }

    #[test]
    fn leftover_windows_listen_rows_skip_empty_and_malformed_output() {
        assert_eq!(
            parse_windows_listen_rows("42|127.0.0.1\n43|::1\n", 9222).unwrap(),
            vec![(42, "127.0.0.1:9222".into()), (43, "::1:9222".into())]
        );
        assert!(parse_windows_listen_rows("", 9222).is_none());
        assert!(parse_windows_listen_rows("Get-NetTCPConnection : no matching\n", 9222).is_none());
        assert_eq!(
            parse_windows_listen_rows("not-a-row\n7|127.0.0.1\n0|127.0.0.1\n", 9222).unwrap(),
            vec![(7, "127.0.0.1:9222".into())]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn codex_reads_openai_application_support_port_records_only() {
        let home = Path::new("/Users/fixture");
        let files = devtools_port_files(
            HostKind::Codex,
            Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"),
            home,
        );
        assert!(files.contains(&home.join("Library/Application Support/ChatGPT/DevToolsActivePort")));
        assert!(files.contains(&home.join("Library/Application Support/Codex/DevToolsActivePort")));
        assert!(files
            .contains(&home.join("Library/Application Support/com.openai.chat/DevToolsActivePort")));
        for unsupported in [
            HostKind::Antigravity,
            HostKind::CursorGrok,
            HostKind::Gemini,
        ] {
            assert!(devtools_port_files(unsupported, Path::new("Other"), home).is_empty());
        }
    }

    #[test]
    fn chatgpt_restart_messages_name_the_application_being_reopened() {
        assert_eq!(HostKind::Codex.restart_app_name(), "ChatGPT");
        let message = wait_until_loopback_devtools_listening(
            HostKind::Codex,
            Path::new("/missing/ChatGPT"),
            Duration::ZERO,
            &HashSet::new(),
        )
        .unwrap_err();
        assert!(message.starts_with("ChatGPT 已重新打开"));
        assert!(message.contains("会话概览仍未就绪"));
    }

    #[test]
    fn cursor_helpers_belong_to_the_resolved_cursor_bundle_only() {
        let binary = Path::new("/Applications/Cursor.app/Contents/MacOS/Cursor");
        for comm in [
            "/Applications/Cursor.app/Contents/MacOS/Cursor",
            "/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Renderer).app/Contents/MacOS/Cursor Helper (Renderer)",
        ] {
            assert!(listing_proves_host_owner(comm, binary), "rejected {comm}");
        }
        for comm in [
            "/tmp/Cursor",
            "/Applications/Cursor.app.old/Contents/MacOS/Cursor",
            "/Applications/Cursor.app/../Other.app/Contents/MacOS/Cursor",
            "/Applications/Grok Bot.app/Contents/MacOS/Cursor",
            "Cursor Helper (Renderer)",
        ] {
            assert!(!listing_proves_host_owner(comm, binary), "accepted {comm}");
        }
        assert!(comm_matches_host_binary("Cursor Helper (Renderer)", binary));
        assert!(!comm_matches_host_binary("Cursor HelperUnrelated", binary));
    }

    #[test]
    fn devtools_record_alone_does_not_prove_a_listening_port() {
        let scratch = Scratch::new();
        let file = scratch.0.join("DevToolsActivePort");
        fs::write(&file, "9222\n/devtools/browser/cursor-1234\n").unwrap();
        let files = [file];
        let mut calls = 0;
        let deadline = Instant::now() + Duration::from_secs(1);
        assert_eq!(
            probe_devtools_port_files(&files, deadline, |port, limit| {
                calls += 1;
                assert_eq!(port, 9222);
                assert_eq!(limit, deadline);
                false // 端口未监听、绑定外网或进程不属于 Cursor 均不能算就绪。
            }),
            None
        );
        assert_eq!(calls, 1);
        assert_eq!(
            probe_devtools_port_files(&files, deadline, |_, _| true),
            Some(9222)
        );
    }

    #[test]
    fn port_probe_ignores_missing_malformed_and_oversized_records() {
        let scratch = Scratch::new();
        let missing = scratch.0.join("missing");
        let invalid = scratch.0.join("invalid");
        let oversized = scratch.0.join("oversized");
        fs::write(&invalid, "9222\n/devtools/page/cursor").unwrap();
        fs::write(
            &oversized,
            format!("9222\n/devtools/browser/{}", "a".repeat(1024)),
        )
        .unwrap();
        assert_eq!(
            probe_devtools_port_files(
                &[missing, invalid, oversized, scratch.0.clone()],
                Instant::now() + Duration::from_secs(1),
                |_, _| panic!("invalid record reached the listener probe"),
            ),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn port_probe_does_not_follow_linked_records() {
        let scratch = Scratch::new();
        let original = scratch.0.join("original");
        let linked = scratch.0.join("DevToolsActivePort");
        fs::write(&original, "9222\n/devtools/browser/cursor-1234").unwrap();
        std::os::unix::fs::symlink(&original, &linked).unwrap();
        assert_eq!(
            probe_devtools_port_files(
                &[linked],
                Instant::now() + Duration::from_secs(1),
                |_, _| { panic!("linked record reached the listener probe") }
            ),
            None
        );
    }

    #[test]
    fn port_probe_does_not_accept_a_result_after_its_deadline() {
        let scratch = Scratch::new();
        let file = scratch.0.join("DevToolsActivePort");
        fs::write(&file, "9222\n/devtools/browser/cursor-1234").unwrap();
        let files = [file];
        assert_eq!(
            probe_devtools_port_files(&files, Instant::now(), |_, _| {
                panic!("expired probe must not run")
            }),
            None
        );
        assert_eq!(
            probe_devtools_port_files(
                &files,
                Instant::now() + Duration::from_millis(30),
                |_, deadline| {
                    thread::sleep(
                        deadline.saturating_duration_since(Instant::now())
                            + Duration::from_millis(5),
                    );
                    true
                }
            ),
            None
        );
    }

    #[test]
    fn matches_chatgpt_helpers_short_comm_and_bundle_paths() {
        let bin = Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        assert!(comm_matches_host_binary("ChatGPT", bin));
        assert!(comm_matches_host_binary(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            bin
        ));
        assert!(comm_matches_host_binary(
            "/Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper.app/Contents/MacOS/ChatGPT Helper",
            bin
        ));
        assert!(comm_matches_host_binary("ChatGPT Helper (GPU)", bin));
        assert!(!comm_matches_host_binary("Codex", bin));
        assert!(!comm_matches_host_binary("Safari", bin));
        assert!(!comm_matches_host_binary("ChatGPTExtra", bin));
        assert!(!comm_matches_host_binary("Antigravity", bin));
    }

    #[test]
    fn loopback_listen_names_only_accept_loopback() {
        assert!(is_loopback_listen_name("127.0.0.1:9222", 9222));
        assert!(is_loopback_listen_name("[::1]:9222", 9222));
        assert!(is_loopback_listen_name("::1:9222", 9222));
        assert!(!is_loopback_listen_name("0.0.0.0:9222", 9222));
        assert!(!is_loopback_listen_name("*:9222", 9222));
        assert!(!is_loopback_listen_name("192.168.1.8:9222", 9222));
        assert!(!is_loopback_listen_name("127.0.0.1:9223", 9222));
        assert!(!is_loopback_listen_name("127.0.0.1", 9222));
        assert!(!is_loopback_listen_name("localhost:9222", 9222));
    }

    #[test]
    fn process_paths_do_not_fall_back_to_a_shared_name() {
        let binary = Path::new("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT");
        for other in [
            "/tmp/ChatGPT",
            "/Users/another/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            "/Applications/Codex.app/Contents/MacOS/Codex",
            "ChatGPT HelperUnrelated",
        ] {
            assert!(!comm_matches_host_binary(other, binary), "matched {other}");
        }
        assert!(!listing_proves_host_owner(
            "ChatGPT\nChatGPT Helper (GPU)",
            binary
        ));
        assert!(!listing_proves_host_owner("/tmp/ChatGPT", binary));
        assert!(listing_proves_host_owner(binary.to_str().unwrap(), binary));
    }

    #[test]
    fn windows_process_comparison_uses_the_same_path_form_as_powershell() {
        assert_eq!(
            windows_process_path(Path::new(r"\\?\C:\Apps\ChatGPT.exe")),
            r"C:\Apps\ChatGPT.exe"
        );
        assert_eq!(
            windows_process_path(Path::new(r"\\?\UNC\server\apps\ChatGPT.exe")),
            r"\\server\apps\ChatGPT.exe"
        );
        assert_eq!(
            windows_process_path(Path::new(r"C:\Apps\ChatGPT.exe")),
            r"C:\Apps\ChatGPT.exe"
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn listening_loopback_port_is_detected_and_released_port_is_not() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let deadline = || Instant::now() + Duration::from_secs(4);
        assert_eq!(
            loopback_listener_pids(port, deadline()).unwrap(),
            [std::process::id()].into_iter().collect()
        );
        drop(listener);
        thread::sleep(Duration::from_millis(80));
        assert!(loopback_listener_pids(port, deadline()).is_none());
        let leftover = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let leftover_port = leftover.local_addr().unwrap().port();
        drop(leftover);
        thread::sleep(Duration::from_millis(40));
        let started = Instant::now();
        assert!(!loopback_tcp_port_is_listening(
            leftover_port,
            Path::new("/missing/Cursor"),
            Instant::now() + Duration::from_secs(4),
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
        let external = TcpListener::bind(("0.0.0.0", 0)).unwrap();
        assert!(
            loopback_listener_pids(external.local_addr().unwrap().port(), deadline()).is_none()
        );
    }

    #[test]
    fn devtools_records_require_a_port_and_browser_endpoint() {
        assert_eq!(
            parse_devtools_port("9222\n/devtools/browser/abcd-1234\n"),
            Some(9222)
        );
        for raw in [
            "0\n/devtools/browser/abcd",
            "65536\n/devtools/browser/abcd",
            "9222",
            "9222\n",
            "9222\n/devtools/browser/",
            "9222\nhttp://elsewhere",
        ] {
            assert_eq!(parse_devtools_port(raw), None, "accepted {raw}");
        }
    }

    #[test]
    fn listener_records_require_a_process_owner() {
        assert_eq!(
            parse_lsof_listeners("p42\nf10\nn127.0.0.1:9222\np43\nn[::1]:9222\n").unwrap(),
            vec![(42, "127.0.0.1:9222".into()), (43, "[::1]:9222".into())]
        );
        assert!(parse_lsof_listeners("n127.0.0.1:9222").is_none());
        assert!(parse_lsof_listeners("p0\nn127.0.0.1:9222").is_none());
        assert!(parse_lsof_listeners("").is_none());
    }

    #[test]
    fn polling_waits_for_readiness_and_stops_at_deadline() {
        assert_eq!(SAFE_RESTART_CDP_WAIT, Duration::from_secs(10));
        let mut calls = 0;
        assert_eq!(
            poll_until_port_ready(Duration::from_secs(1), |_| {
                calls += 1;
                (calls == 2).then_some(9222)
            }),
            Some(9222)
        );
        assert_eq!(calls, 2);
        let started = Instant::now();
        assert_eq!(
            poll_until_port_ready(Duration::from_millis(25), |_| None),
            None
        );
        assert!(started.elapsed() < Duration::from_millis(200));
        assert_eq!(
            poll_until_port_ready(Duration::from_millis(5), |_| {
                thread::sleep(Duration::from_millis(10));
                Some(9222)
            }),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolves_linked_installations_without_trusting_escaping_links() {
        use std::os::unix::fs::symlink;
        let scratch = Scratch::new();
        let root = &scratch.0;
        let binary = root.join("Real.app/Contents/MacOS/Cursor");
        fs::create_dir_all(binary.parent().unwrap()).unwrap();
        fs::write(&binary, "fixture, not an official executable").unwrap();
        symlink(root.join("Real.app"), root.join("Linked.app")).unwrap();
        let link = root.join("Linked.app/Contents/MacOS/Cursor");
        assert_eq!(resolve_real_file(&link), Some(binary.clone()));
        assert!(comm_matches_host_binary(link.to_str().unwrap(), &binary));
        for host in [HostKind::Codex, HostKind::Antigravity, HostKind::CursorGrok] {
            assert!(verify_binary_signature(host, &link).is_err());
        }
        let outside = root.join("outside");
        fs::write(&outside, "unrelated").unwrap();
        let escape = binary.parent().unwrap().join("Helper");
        symlink(&outside, &escape).unwrap();
        assert!(!comm_matches_host_binary(escape.to_str().unwrap(), &binary));
        symlink(root.join("missing"), root.join("broken")).unwrap();
        assert!(resolve_real_file(&root.join("broken")).is_none());
        assert!(resolve_real_file(&root.join("Real.app")).is_none());
    }
}


#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    #[test]
    fn restart_excludes_manual_and_automatic_open() {
        let _restart = DESKTOP_OPEN_LOCK.lock().unwrap();
        std::thread::spawn(|| {
            assert!(open_installed_desktop_host(HostKind::Codex).is_err());
            assert!(auto_open_verified_chatgpt_if_absent().is_err());
        }).join().unwrap();
    }
}
