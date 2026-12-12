use crate::paths::{atomic_write_private_file, ensure_gptbox_private_data_dir};
use crate::system::{output_before, user_error};
use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::env;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

pub const DEFAULT_LOOPBACK_HOST: &str = "127.0.0.1";
/// 非主动退出后等待这么久再拉起，避免立刻打满。
const HEAL_RESTART_DELAY: Duration = Duration::from_secs(1);
/// 自动重启次数按这个滑动窗口计算。
const HEAL_WINDOW: Duration = Duration::from_secs(60);
const HEAL_MAX_AUTOMATIC_RESTARTS: usize = 3;
/// 留给 Node `server.close()` 做完 CDP detach / quiesce，到点才 kill。
const GRACEFUL_STOP_BUDGET: Duration = Duration::from_secs(8);
const CIRCUIT_MESSAGE: &str =
    "本地服务短时间内连续退出，已停止自动重启。请保存工作后重新打开 GPTBox";
const RESTARTING_MESSAGE: &str = "本地服务意外退出，正在重新连接";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopbackConnectionInfo {
    /// 严格仅绑定 127.0.0.1 的回环控制面地址
    pub base_url: String,
    /// 启动期随机生成的 256-bit 一次性鉴权口令（对应请求头 `X-GPTBox-Access`）
    pub access_token: String,
    pub daemon_running: bool,
    pub pid: Option<u32>,
    pub entry_script: Option<String>,
    pub data_dir: String,
    pub diagnostic: Option<String>,
}

pub struct SidecarManager {
    inner: Arc<Mutex<SidecarInner>>,
}

struct SidecarInner {
    port: u16,
    access_token: String,
    data_dir: PathBuf,
    child: Option<Child>,
    entry_script: Option<PathBuf>,
    node_binary: Option<PathBuf>,
    last_diagnostic: Option<String>,
    shutting_down: bool,
    automatic_restarts: Vec<Instant>,
    circuit_open: bool,
    heal_due: Option<Instant>,
    spawn_in_progress: bool,
    supervisor: Option<thread::JoinHandle<()>>,
}

impl SidecarManager {
    pub fn new() -> Result<Self, String> {
        let data_dir = ensure_gptbox_private_data_dir()?;
        let port = crate::system::app_var("PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(0);

        let access_token = match crate::system::app_var("ACCESS_TOKEN") {
            Ok(existing)
                if existing.len() == 64
                    && existing
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) =>
            {
                existing
            }
            Ok(_) => {
                return Err("本地连接的访问口令格式不正确，请检查启动配置后重新打开 GPTBox".into())
            }
            _ => generate_one_time_access_token()?,
        };

        Ok(Self {
            inner: Arc::new(Mutex::new(SidecarInner {
                port,
                access_token,
                data_dir,
                child: None,
                entry_script: None,
                node_binary: None,
                last_diagnostic: None,
                shutting_down: false,
                automatic_restarts: Vec::new(),
                circuit_open: false,
                heal_due: None,
                spawn_in_progress: false,
                supervisor: None,
            })),
        })
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, SidecarInner>, String> {
        self.inner
            .lock()
            .map_err(|err| user_error("本地服务暂时不可用，请重新打开 GPTBox", err))
    }

    pub fn ensure_started(
        &self,
        app: Option<&AppHandle>,
    ) -> Result<LoopbackConnectionInfo, String> {
        let mut guard = self.lock()?;
        if guard.shutting_down {
            return Err("本地服务正在退出，请重新打开 GPTBox".into());
        }
        if observe_child(&mut guard)?.is_some() {
            let pid = guard.child.as_ref().map(|child| child.id());
            return Ok(Self::snapshot_locked(&guard, true, pid));
        }
        if guard.circuit_open && guard.heal_due.is_none() && !guard.spawn_in_progress {
            return Err(guard
                .last_diagnostic
                .clone()
                .unwrap_or_else(|| CIRCUIT_MESSAGE.to_string()));
        }
        if guard.heal_due.is_some() || guard.spawn_in_progress {
            drop(guard);
            return self.wait_for_automatic_restart();
        }

        let Some(entry) = guard
            .entry_script
            .clone()
            .or_else(|| resolve_core_sidecar_entry(app))
        else {
            let err = "GPTBox 缺少启动所需的组件，请重新安装完整版本后再试".to_string();
            guard.last_diagnostic = Some(err.clone());
            return Err(err);
        };
        let node_bin = if let Some(path) = guard.node_binary.clone() {
            path
        } else {
            match resolve_node_binary(app, &entry) {
                Ok(path) => path,
                Err(err) => {
                    guard.last_diagnostic = Some(err.clone());
                    return Err(err);
                }
            }
        };
        guard.entry_script = Some(entry.clone());
        guard.node_binary = Some(node_bin.clone());
        let spec = SpawnSpec {
            node_binary: node_bin,
            entry,
            port: guard.port,
            access_token: guard.access_token.clone(),
            data_dir: guard.data_dir.clone(),
        };
        match spawn_sidecar(&spec) {
            Ok((child, port)) => {
                let pid = child.id();
                guard.port = port;
                guard.child = Some(child);
                guard.last_diagnostic = None;
                guard.circuit_open = false;
                Self::ensure_supervisor(&mut guard, &self.inner);
                Ok(Self::snapshot_locked(&guard, true, Some(pid)))
            }
            Err(err) => {
                guard.last_diagnostic = Some(err.clone());
                Err(err)
            }
        }
    }

    fn wait_for_automatic_restart(&self) -> Result<LoopbackConnectionInfo, String> {
        let deadline = Instant::now() + HEAL_RESTART_DELAY + Duration::from_secs(21);
        loop {
            if Instant::now() >= deadline {
                return Err("本地服务尚未恢复，请重新打开 GPTBox 后再试".into());
            }
            thread::sleep(Duration::from_millis(50));
            let mut guard = self.lock()?;
            if guard.shutting_down {
                return Err("本地服务正在退出，请重新打开 GPTBox".into());
            }
            if let Some(pid) = observe_child(&mut guard)? {
                return Ok(Self::snapshot_locked(&guard, true, Some(pid)));
            }
            if guard.spawn_in_progress || guard.heal_due.is_some() {
                continue;
            }
            if guard.circuit_open || guard.last_diagnostic.is_some() {
                return Err(guard
                    .last_diagnostic
                    .clone()
                    .unwrap_or_else(|| CIRCUIT_MESSAGE.to_string()));
            }
        }
    }

    pub fn connection_info(&self) -> Result<LoopbackConnectionInfo, String> {
        let mut guard = self.lock()?;
        let pid = observe_child(&mut guard)?;
        Ok(Self::snapshot_locked(&guard, pid.is_some(), pid))
    }

    pub fn shutdown(&self) {
        let (child, supervisor) = {
            let Ok(mut guard) = self.inner.lock() else {
                return;
            };
            guard.shutting_down = true;
            guard.heal_due = None;
            let child = guard.child.take();
            let supervisor = guard.supervisor.take();
            (child, supervisor)
        };
        if let Some(mut child) = child {
            stop_child(&mut child);
        }
        if let Some(handle) = supervisor {
            let _ = handle.join();
        }
        if let Ok(guard) = self.inner.lock() {
            let _ = std::fs::remove_file(guard.data_dir.join("loopback-runtime.json"));
        }
    }

    fn ensure_supervisor(guard: &mut SidecarInner, shared: &Arc<Mutex<SidecarInner>>) {
        if guard.supervisor.is_some() || guard.shutting_down {
            return;
        }
        let shared = Arc::clone(shared);
        guard.supervisor = Some(thread::spawn(move || supervise(shared)));
    }

    fn snapshot_locked(
        guard: &SidecarInner,
        daemon_running: bool,
        pid: Option<u32>,
    ) -> LoopbackConnectionInfo {
        LoopbackConnectionInfo {
            base_url: format!("http://{}:{}", DEFAULT_LOOPBACK_HOST, guard.port),
            access_token: guard.access_token.clone(),
            daemon_running,
            pid,
            entry_script: guard
                .entry_script
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            data_dir: guard.data_dir.to_string_lossy().into_owned(),
            diagnostic: guard.last_diagnostic.clone(),
        }
    }
}

impl Drop for SidecarManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn generate_one_time_access_token() -> Result<String, String> {
    let mut random_bytes = [0u8; 32];
    getrandom::getrandom(&mut random_bytes)
        .map_err(|e| user_error("暂时无法建立安全的本地连接，请重新打开 GPTBox 后再试", e))?;
    Ok(hex::encode(random_bytes))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    host: String,
    port: u16,
    ready: bool,
}

/// 首行 JSON 握手最多 1024 字节（含换行）。读完后必须继续持有 stdout 读端并排空，
/// 否则 Node 向已关闭管道写入会收到 EPIPE，64KB 管道写满也会把守护进程卡死。
fn read_capped_line(reader: &mut impl BufRead, cap: usize) -> Option<String> {
    let mut buf = Vec::new();
    loop {
        let available = reader.fill_buf().ok()?;
        if available.is_empty() {
            return None;
        }
        let newline = available.iter().position(|&b| b == b'\n');
        let want = newline.map_or(available.len(), |i| i + 1);
        let room = cap.saturating_sub(buf.len());
        let take = want.min(room);
        buf.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() && take == want {
            break;
        }
        if buf.len() >= cap {
            return None;
        }
    }
    if buf.is_empty() || buf.len() > 1024 || buf.last() != Some(&b'\n') {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn parse_ready_line(line: &str) -> Option<u16> {
    serde_json::from_str::<Ready>(line)
        .ok()
        .filter(|value| value.ready && value.host == DEFAULT_LOOPBACK_HOST && value.port != 0)
        .map(|value| value.port)
}

fn read_ready(child: &mut Child) -> Result<u16, String> {
    let stdout = child
        .stdout
        .take()
        .ok_or("本地服务未能建立连接，请重新打开 GPTBox 后再试")?;
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let ready = read_capped_line(&mut reader, 1025)
            .as_deref()
            .and_then(parse_ready_line);
        let _ = tx.send(ready);
        let _ = std::io::copy(&mut reader, &mut std::io::sink());
    });
    rx.recv_timeout(Duration::from_secs(12))
        .ok()
        .flatten()
        .ok_or_else(|| {
            "本地服务尚未就绪，请稍候重新打开 GPTBox；若仍无法连接，请重新安装完整版本".into()
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HealDecision {
    ScheduleRestart { delay: Duration },
    CircuitOpen,
    Suppressed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StopAction {
    Reaped,
    Wait,
    ForceKill,
}

fn heal_decision(recent_restart_ages: &[Duration]) -> HealDecision {
    let in_window = recent_restart_ages
        .iter()
        .filter(|age| **age <= HEAL_WINDOW)
        .count();
    if in_window >= HEAL_MAX_AUTOMATIC_RESTARTS {
        HealDecision::CircuitOpen
    } else {
        HealDecision::ScheduleRestart {
            delay: HEAL_RESTART_DELAY,
        }
    }
}

/// 60 秒滑动窗口内最多记 3 次自动重启。第 4 次异常退出熔断，主动退出不计。
fn classify_unexpected_exit(
    shutting_down: bool,
    restart_stamps: &mut Vec<Instant>,
    now: Instant,
) -> HealDecision {
    if shutting_down {
        return HealDecision::Suppressed;
    }
    restart_stamps.retain(|stamp| now.saturating_duration_since(*stamp) <= HEAL_WINDOW);
    let ages: Vec<Duration> = restart_stamps
        .iter()
        .map(|stamp| now.saturating_duration_since(*stamp))
        .collect();
    let decision = heal_decision(&ages);
    if matches!(decision, HealDecision::ScheduleRestart { .. }) {
        restart_stamps.push(now);
    }
    decision
}

fn record_unexpected_exit(guard: &mut SidecarInner, detail: &str, now: Instant) {
    match classify_unexpected_exit(guard.shutting_down, &mut guard.automatic_restarts, now) {
        HealDecision::Suppressed => {}
        HealDecision::CircuitOpen => {
            guard.circuit_open = true;
            guard.heal_due = None;
            guard.last_diagnostic = Some(user_error(CIRCUIT_MESSAGE, detail));
        }
        HealDecision::ScheduleRestart { delay } => {
            guard.circuit_open = false;
            guard.heal_due = Some(now + delay);
            guard.last_diagnostic = Some(user_error(RESTARTING_MESSAGE, detail));
        }
    }
}

fn observe_child(guard: &mut SidecarInner) -> Result<Option<u32>, String> {
    let status = if let Some(child) = guard.child.as_mut() {
        match child.try_wait() {
            Ok(None) => return Ok(Some(child.id())),
            Ok(Some(status)) => status,
            Err(err) => {
                let message = user_error("暂时无法确认本地服务是否运行，请重新打开 GPTBox", err);
                guard.last_diagnostic = Some(message.clone());
                return Err(message);
            }
        }
    } else {
        return Ok(None);
    };
    guard.child = None;
    if !guard.shutting_down {
        record_unexpected_exit(guard, &status.to_string(), Instant::now());
    }
    Ok(None)
}

fn graceful_stop_action(elapsed: Duration, exited: bool) -> StopAction {
    if exited {
        StopAction::Reaped
    } else if elapsed >= GRACEFUL_STOP_BUDGET {
        StopAction::ForceKill
    } else {
        StopAction::Wait
    }
}

struct SpawnSpec {
    node_binary: PathBuf,
    entry: PathBuf,
    port: u16,
    access_token: String,
    data_dir: PathBuf,
}

fn spawn_spec(guard: &SidecarInner) -> Option<SpawnSpec> {
    Some(SpawnSpec {
        node_binary: guard.node_binary.clone()?,
        entry: guard.entry_script.clone()?,
        port: guard.port,
        access_token: guard.access_token.clone(),
        data_dir: guard.data_dir.clone(),
    })
}

fn spawn_sidecar(spec: &SpawnSpec) -> Result<(Child, u16), String> {
    let mut cmd = Command::new(&spec.node_binary);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if spec.entry.extension().and_then(|ext| ext.to_str()) == Some("ts") {
        cmd.arg("--experimental-strip-types");
    }
    cmd.arg(&spec.entry).arg("--bootstrap-stdio");
    if let Some(work_dir) = spec.entry.parent().and_then(Path::parent) {
        cmd.current_dir(work_dir);
    }
    cmd.env("GPTBOX_HOST", DEFAULT_LOOPBACK_HOST)
        .env("GPTBOX_PORT", spec.port.to_string())
        .env("GPTBOX_ACCESS_TOKEN", &spec.access_token)
        .env("GPTBOX_DATA_DIR", &spec.data_dir)
        // Background refreshes are gated by `manual: false` in policy.ts; manual user refreshes may request Keychain once.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(test)]
    cmd.env("GPTBOX_BYPASS_ONLY", "1");
    let mut child = cmd.spawn().map_err(|err| {
        user_error(
            "本地服务未能启动，请重新打开 GPTBox 后再试",
            format!("{}: {err}", spec.node_binary.display()),
        )
    })?;
    match read_ready(&mut child).and_then(|port| {
        let meta = serde_json::json!({ "host": DEFAULT_LOOPBACK_HOST, "port": port });
        atomic_write_private_file(
            &spec.data_dir.join("loopback-runtime.json"),
            meta.to_string().as_bytes(),
        )?;
        Ok(port)
    }) {
        Ok(port) => Ok((child, port)),
        Err(err) => {
            stop_child(&mut child);
            Err(err)
        }
    }
}

fn supervise(shared: Arc<Mutex<SidecarInner>>) {
    loop {
        thread::sleep(Duration::from_millis(100));
        let spec = {
            let Ok(mut guard) = shared.lock() else {
                return;
            };
            if guard.shutting_down {
                return;
            }
            if observe_child(&mut guard).is_err() {
                continue;
            }
            if guard.shutting_down {
                return;
            }
            let due = guard.heal_due.is_some_and(|due| Instant::now() >= due);
            if !due || guard.child.is_some() || guard.circuit_open || guard.spawn_in_progress {
                continue;
            }
            let Some(spec) = spawn_spec(&guard) else {
                guard.heal_due = None;
                guard.last_diagnostic =
                    Some("GPTBox 缺少启动所需的组件，请重新安装完整版本后再试".into());
                continue;
            };
            guard.heal_due = None;
            guard.spawn_in_progress = true;
            spec
        };
        let spawned = spawn_sidecar(&spec);
        let Ok(mut guard) = shared.lock() else {
            if let Ok((mut child, _)) = spawned {
                stop_child(&mut child);
            }
            return;
        };
        guard.spawn_in_progress = false;
        if guard.shutting_down || guard.child.is_some() {
            let shutting_down = guard.shutting_down;
            drop(guard);
            if let Ok((mut child, _)) = spawned {
                stop_child(&mut child);
            }
            if shutting_down {
                return;
            }
            continue;
        }
        match spawned {
            Ok((child, port)) => {
                guard.port = port;
                guard.child = Some(child);
                guard.last_diagnostic = None;
                guard.circuit_open = false;
            }
            Err(err) => {
                guard.last_diagnostic = Some(err);
            }
        }
    }
}

/// 先关 stdin，让 Node 走 `server.close()`；Unix 再补 SIGTERM。
/// 等到进程自己退出，最多 8 秒，到点才 kill。
fn stop_child(child: &mut Child) -> Option<ExitStatus> {
    drop(child.stdin.take());
    signal_graceful_shutdown(child);
    let started = Instant::now();
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if graceful_stop_action(started.elapsed(), false) == StopAction::ForceKill {
            let _ = child.kill();
            return child.wait().ok();
        }
        let rest = GRACEFUL_STOP_BUDGET.saturating_sub(started.elapsed());
        thread::sleep(Duration::from_millis(25).min(rest));
    }
}

#[cfg(unix)]
fn signal_graceful_shutdown(child: &Child) {
    let _ = Command::new("/bin/kill")
        .args(["-s", "TERM", &child.id().to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(unix))]
fn signal_graceful_shutdown(_child: &Child) {}

fn parse_node_version(ver: &str) -> Option<(u32, u32, u32)> {
    let trimmed = ver.trim();
    let mut parts = trimmed.strip_prefix('v').unwrap_or(trimmed).split('.');
    let mut part = || {
        let value = parts.next()?;
        (!value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()))
            .then(|| value.parse().ok())
            .flatten()
    };
    let version = (part()?, part()?, part()?);
    parts.next().is_none().then_some(version)
}

/// Node 22.15+（含后续 22.x）以及 Node 23/24 等已提供 `node:sqlite` 的版本。
fn node_version_supported(ver: &str) -> bool {
    parse_node_version(ver).is_some_and(|version| version >= (22, 15, 0))
}

fn versioned_node_binaries(root: &Path, suffix: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };
    let mut versions: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let version = parse_node_version(entry.file_name().to_str()?)?;
            Some((version, entry.path().join(suffix)))
        })
        .collect();
    versions.sort_by(|left, right| right.0.cmp(&left.0));
    versions.into_iter().map(|(_, path)| path).collect()
}

fn node_probe_arguments(entry: &Path) -> Vec<&'static str> {
    let mut args = Vec::new();
    if entry.extension().and_then(|ext| ext.to_str()) == Some("ts") {
        args.push("--experimental-strip-types");
    }
    args.extend(["--input-type=module", "--eval",
        "import { DatabaseSync } from 'node:sqlite'; if (typeof DatabaseSync === 'function') process.stdout.write(process.version)"]);
    args
}

fn node_binary_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let explicit = crate::system::app_var_os("NODE_BIN")
        .or_else(|| crate::system::app_var_os("NODE_BINARY"))
        .map(PathBuf::from);
    node_binary_candidates_for(
        resource_dir,
        explicit.as_deref(),
        crate::paths::user_home_dir().as_deref(),
    )
}

fn node_binary_candidates_for(
    resource_dir: Option<&Path>,
    explicit: Option<&Path>,
    home: Option<&Path>,
) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(resources) = resource_dir {
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        // Finder does not inherit a login shell's PATH. The signed app's own
        // runtime must also win over a developer's environment override.
        paths.push(resources.join("sidecar/runtime").join(name));
        paths.push(resources.join("runtime").join(name));
    }
    if let Some(explicit) = explicit {
        paths.push(explicit.to_path_buf());
    }
    paths.push(PathBuf::from(if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }));
    #[cfg(target_os = "macos")]
    {
        paths.extend([
            "/opt/homebrew/bin/node".into(),
            "/usr/local/bin/node".into(),
        ]);
    }
    #[cfg(unix)]
    if let Some(user) = home {
        paths.push(user.join(".agent-reach/bin/node"));
        paths.push(user.join(".volta/bin/node"));
        paths.extend(versioned_node_binaries(
            &user.join(".nvm/versions/node"),
            Path::new("bin/node"),
        ));
    }
    #[cfg(windows)]
    {
        if let Some(dir) = env::var_os("ProgramFiles") {
            paths.push(PathBuf::from(dir).join("nodejs/node.exe"));
        }
        if let Some(dir) = env::var_os("NVM_SYMLINK") {
            paths.push(PathBuf::from(dir).join("node.exe"));
        }
        let mut nvm_roots = Vec::new();
        if let Some(dir) = env::var_os("NVM_HOME") {
            nvm_roots.push(PathBuf::from(dir));
        }
        if let Some(dir) = env::var_os("APPDATA") {
            nvm_roots.push(PathBuf::from(dir).join("nvm"));
        }
        for root in nvm_roots {
            paths.extend(versioned_node_binaries(&root, Path::new("node.exe")));
        }
        if let Some(dir) = env::var_os("VOLTA_HOME") {
            paths.push(PathBuf::from(dir).join("bin/node.exe"));
        }
        if let Some(user) = home {
            paths.push(user.join(".volta/bin/node.exe"));
        }
        let mut fnm_roots = Vec::new();
        if let Some(dir) = env::var_os("FNM_DIR") {
            fnm_roots.push(PathBuf::from(dir));
        }
        if let Some(dir) = env::var_os("LOCALAPPDATA") {
            let local = PathBuf::from(dir);
            fnm_roots.push(local.join("fnm"));
            paths.push(local.join("Volta/bin/node.exe"));
        }
        for root in fnm_roots {
            paths.extend(versioned_node_binaries(
                &root.join("node-versions"),
                Path::new("installation/node.exe"),
            ));
        }
    }
    let mut seen = std::collections::HashSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    paths
}

fn resolve_node_binary(app: Option<&AppHandle>, entry: &Path) -> Result<PathBuf, String> {
    let resources = app.and_then(|handle| handle.path().resource_dir().ok());
    let paths = node_binary_candidates(resources.as_deref());
    let mut tried = Vec::new();
    for path in paths {
        tried.push(path.display().to_string());
        let mut cmd = Command::new(&path);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        // 打包的 JavaScript 只要求 SQLite；开发态 TypeScript 才验证 strip-types。
        cmd.args(node_probe_arguments(entry));
        if let Ok(out) = output_before(&mut cmd, Instant::now() + Duration::from_secs(3)) {
            let ver = String::from_utf8_lossy(&out.stdout);
            if out.status.success() && node_version_supported(&ver) {
                return Ok(path);
            }
        }
    }
    Err(user_error(
        "GPTBox 需要 Node.js 22.15 或更新版本（支持 Node.js 24）。请安装或更新后重新打开 GPTBox",
        format!(
            "没有找到能运行本地服务并支持 SQLite 的运行环境；检查位置：{}",
            tried.join(", ")
        ),
    ))
}

/// 定位 `@gptbox/core` 守护入口（兼容 Monorepo 开发态与 Tauri 打包资源目录）
fn resolve_core_sidecar_entry(app: Option<&AppHandle>) -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Ok(explicit) = crate::system::app_var("CORE_ENTRY") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }

    // 1. 编译期定位 Monorepo 仓库根下的 packages/core/src/main.ts
    #[cfg(debug_assertions)]
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    #[cfg(debug_assertions)]
    if let Some(repo_root) = manifest_dir
        .parent()
        .and_then(Path::parent)
        .and_then(Path::parent)
    {
        let dev_ts = repo_root
            .join("packages")
            .join("core")
            .join("src")
            .join("main.ts");
        if dev_ts.is_file() {
            return Some(dev_ts);
        }
        let dev_mjs = repo_root
            .join("packages")
            .join("core")
            .join("dist")
            .join("main.js");
        if dev_mjs.is_file() {
            return Some(dev_mjs);
        }
    }

    // 2. 打包运行态资源目录
    if let Some(handle) = app {
        if let Ok(res_dir) = handle.path().resource_dir() {
            let bundled = res_dir.join("sidecar").join("gptbox-core.mjs");
            if bundled.is_file() {
                return Some(bundled);
            }
        }
    }

    None
}

#[tauri::command]
pub fn get_loopback_connection_info(
    sidecar: State<'_, SidecarManager>,
) -> Result<LoopbackConnectionInfo, String> {
    sidecar.connection_info()
}

#[tauri::command]
pub async fn ensure_sidecar_running(app: AppHandle) -> Result<LoopbackConnectionInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<SidecarManager>().ensure_started(Some(&app))
    })
    .await
    .map_err(|e| user_error("本地服务启动中断，请重新打开 GPTBox 后再试", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};

    #[test]
    fn bundled_javascript_does_not_require_type_stripping() {
        assert!(!node_probe_arguments(Path::new("gptbox-core.mjs"))
            .contains(&"--experimental-strip-types"));
        assert!(!node_probe_arguments(Path::new("main.js")).contains(&"--experimental-strip-types"));
        assert!(node_probe_arguments(Path::new("main.ts")).contains(&"--experimental-strip-types"));
    }

    #[test]
    fn packaged_runtime_precedes_environment_and_shell_candidates() {
        let resources = Path::new("/fixture/Resources");
        let explicit = Path::new("/fixture/override/node");
        let paths = node_binary_candidates_for(Some(resources), Some(explicit), None);
        let name = if cfg!(windows) { "node.exe" } else { "node" };
        assert_eq!(paths[0], resources.join("sidecar/runtime").join(name));
        assert!(paths.iter().position(|p| p == explicit).unwrap() > 0);
        assert!(paths.iter().position(|p| p == Path::new(name)).unwrap() > 0);
        assert_eq!(
            paths.iter().collect::<std::collections::HashSet<_>>().len(),
            paths.len()
        );
    }

    #[cfg(unix)]
    #[test]
    fn finder_runtime_candidates_include_user_installations_without_path() {
        let home = Path::new("/fixture/user");
        let paths = node_binary_candidates_for(None, None, Some(home));
        assert!(paths.contains(&home.join(".agent-reach/bin/node")));
        assert!(paths.contains(&home.join(".volta/bin/node")));
        #[cfg(target_os = "macos")]
        {
            assert!(paths.contains(&PathBuf::from("/opt/homebrew/bin/node")));
            assert!(paths.contains(&PathBuf::from("/usr/local/bin/node")));
        }
    }

    #[test]
    fn version_managers_try_newest_semantic_version_first() {
        let root =
            std::env::temp_dir().join(format!("gptbox-node-versions-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _scratch = Scratch(root.clone());
        for version in [
            "v22.9.0",
            "v22.15.0",
            "v24.1.0",
            "v24.0.9",
            "current",
            "v25.0.0-nightly",
        ] {
            std::fs::create_dir(root.join(version)).unwrap();
        }
        assert_eq!(
            versioned_node_binaries(&root, Path::new("bin/node")),
            vec![
                root.join("v24.1.0/bin/node"),
                root.join("v24.0.9/bin/node"),
                root.join("v22.15.0/bin/node"),
                root.join("v22.9.0/bin/node"),
            ]
        );
        assert!(versioned_node_binaries(&root.join("absent"), Path::new("node.exe")).is_empty());
    }

    #[test]
    fn handshake_line_keeps_trailing_stdout_for_the_drain() {
        let payload =
            "{\"host\":\"127.0.0.1\",\"port\":34567,\"ready\":true}\nlog-line-must-stay\n";
        let mut reader = BufReader::new(payload.as_bytes());
        let line = read_capped_line(&mut reader, 1025).unwrap();
        assert_eq!(parse_ready_line(&line), Some(34567));
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "log-line-must-stay\n");
        assert!(read_capped_line(&mut BufReader::new(&b"not json\n"[..]), 1025).is_some());
        assert!(parse_ready_line("not json\n").is_none());
        let oversized = format!("{}\n", "x".repeat(1024));
        assert!(read_capped_line(&mut BufReader::new(oversized.as_bytes()), 1025).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn handshake_keeps_draining_stdout_so_the_child_does_not_get_epipe() {
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                "printf '%s\\n' '{\"host\":\"127.0.0.1\",\"port\":34567,\"ready\":true}'; \
                 i=0; while [ \"$i\" -lt 40 ]; do printf 'log-line\\n'; i=$((i+1)); sleep 0.05; done",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert_eq!(read_ready(&mut child).unwrap(), 34567);
        thread::sleep(Duration::from_millis(250));
        assert!(
            child.try_wait().unwrap().is_none(),
            "child exited after handshake; stdout was closed and Node would see EPIPE"
        );
        stop_child(&mut child);
    }

    #[test]
    fn accepts_node_22_15_and_24_plus() {
        assert!(node_version_supported("v22.15.0"));
        assert!(node_version_supported("v22.16.0\n"));
        assert!(node_version_supported("v24.22.3"));
        assert!(node_version_supported("v23.11.0"));
        assert!(!node_version_supported("v22.14.1"));
        assert!(!node_version_supported("v18.20.8"));
        assert!(!node_version_supported("v21.7.3"));
        assert!(!node_version_supported("not-a-version"));
    }

    #[test]
    fn rejects_incomplete_or_prerelease_node_versions() {
        for version in [
            "v22.15",
            "v24.0.bad",
            "vv24.0.0",
            "v24.0.0-nightly",
            "v24.0.0.1",
            "+24.0.0",
        ] {
            assert!(!node_version_supported(version), "accepted {version}");
        }
    }

    #[test]
    fn real_sidecar_uses_handshake_port_and_closes_sqlite_on_eof() {
        let node = resolve_node_binary(None, Path::new("main.ts")).unwrap();
        let path = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("gptbox-native-test-{}", std::process::id()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path).unwrap();
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _scratch = Scratch(path.clone());
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap();
        let setup = "import {StorageEngine} from './packages/core/src/storage.ts'; const s=new StorageEngine(process.argv[1]);s.setPreference('refreshMode','manual_only');s.close()";
        assert!(Command::new(&node)
            .current_dir(root)
            .args([
                "--experimental-strip-types",
                "--input-type=module",
                "-e",
                setup
            ])
            .arg(&path)
            .status()
            .unwrap()
            .success());
        let occupied = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let requested = occupied.local_addr().unwrap().port();
        let token = "ab".repeat(32);
        let manager = SidecarManager {
            inner: Arc::new(Mutex::new(SidecarInner {
                port: requested,
                access_token: token.clone(),
                data_dir: path.clone(),
                child: None,
                // Tests have no AppHandle to resolve bundled assets in release mode.
                entry_script: Some(root.join("packages/core/src/main.ts")),
                node_binary: None,
                last_diagnostic: None,
                shutting_down: false,
                automatic_restarts: Vec::new(),
                circuit_open: false,
                heal_due: None,
                spawn_in_progress: false,
                supervisor: None,
            })),
        };
        let info = manager.ensure_started(None).unwrap();
        assert!(info.daemon_running, "{:?}", info.diagnostic);
        assert_eq!(info.pid, manager.ensure_started(None).unwrap().pid);
        let meta = std::fs::read_to_string(path.join("loopback-runtime.json")).unwrap();
        assert!(!meta.contains(&token));
        let address = info.base_url.strip_prefix("http://").unwrap();
        let port = serde_json::from_str::<serde_json::Value>(&meta).unwrap()["port"]
            .as_u64()
            .unwrap();
        assert_ne!(port, u64::from(requested));
        assert_eq!(address, format!("127.0.0.1:{port}"));
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        write!(stream, "GET /api/v1/state HTTP/1.1\r\nHost: {address}\r\nX-GPTBox-Access: {token}\r\nConnection: close\r\n\r\n").unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200"));
        assert!(response.contains(r#""host":"codex""#));
        manager.shutdown();
        assert!(!manager.connection_info().unwrap().daemon_running);
        assert!(manager.inner.lock().unwrap().supervisor.is_none());
        assert!(!path.join("loopback-runtime.json").exists());
        assert!(Command::new(node)
            .current_dir(root)
            .args([
                "--experimental-strip-types",
                "--input-type=module",
                "-e",
                setup
            ])
            .arg(path)
            .status()
            .unwrap()
            .success());
    }

    fn empty_inner() -> SidecarInner {
        SidecarInner {
            port: 0,
            access_token: "ab".repeat(32),
            data_dir: PathBuf::from("/tmp/gptbox-heal"),
            child: None,
            entry_script: None,
            node_binary: None,
            last_diagnostic: None,
            shutting_down: false,
            automatic_restarts: Vec::new(),
            circuit_open: false,
            heal_due: None,
            spawn_in_progress: false,
            supervisor: None,
        }
    }

    #[test]
    fn unexpected_exit_restarts_three_times_then_the_fourth_opens_the_circuit() {
        assert_eq!(HEAL_RESTART_DELAY, Duration::from_secs(1));
        assert_eq!(HEAL_WINDOW, Duration::from_secs(60));
        assert_eq!(HEAL_MAX_AUTOMATIC_RESTARTS, 3);
        let mut stamps = Vec::new();
        let start = Instant::now();
        for step in 0..3 {
            assert_eq!(
                classify_unexpected_exit(false, &mut stamps, start + Duration::from_secs(step)),
                HealDecision::ScheduleRestart {
                    delay: Duration::from_secs(1)
                }
            );
        }
        assert_eq!(
            classify_unexpected_exit(false, &mut stamps, start + Duration::from_secs(3)),
            HealDecision::CircuitOpen
        );
        assert_eq!(stamps.len(), 3);
        assert_eq!(
            classify_unexpected_exit(true, &mut stamps, start + Duration::from_secs(4)),
            HealDecision::Suppressed
        );
        assert_eq!(stamps.len(), 3, "shutdown must not record another restart");
        assert_eq!(
            classify_unexpected_exit(false, &mut stamps, start + Duration::from_secs(64)),
            HealDecision::ScheduleRestart {
                delay: Duration::from_secs(1)
            },
            "restarts older than 60s leave the window and healing can resume"
        );

        let mut boundary = vec![
            start,
            start + Duration::from_secs(30),
            start + Duration::from_secs(60),
        ];
        assert_eq!(
            classify_unexpected_exit(false, &mut boundary, start + Duration::from_secs(60)),
            HealDecision::CircuitOpen,
            "a restart exactly 60s old still counts toward the three"
        );

        let mut guard = empty_inner();
        let now = Instant::now();
        for step in 0..3 {
            record_unexpected_exit(&mut guard, "exit", now + Duration::from_secs(step));
            assert!(!guard.circuit_open);
            assert_eq!(
                guard.heal_due,
                Some(now + Duration::from_secs(step) + Duration::from_secs(1))
            );
            assert_eq!(guard.last_diagnostic.as_deref(), Some(RESTARTING_MESSAGE));
        }
        record_unexpected_exit(&mut guard, "exit", now + Duration::from_secs(3));
        assert!(guard.circuit_open);
        assert!(guard.heal_due.is_none());
        assert_eq!(guard.last_diagnostic.as_deref(), Some(CIRCUIT_MESSAGE));
        assert_eq!(guard.automatic_restarts.len(), 3);

        let mut quiet = empty_inner();
        quiet.shutting_down = true;
        record_unexpected_exit(&mut quiet, "exit", now);
        assert!(!quiet.circuit_open);
        assert!(quiet.heal_due.is_none());
        assert!(quiet.automatic_restarts.is_empty());
        assert!(quiet.last_diagnostic.is_none());
    }

    #[test]
    fn graceful_stop_waits_for_detach_and_only_then_kills() {
        assert_eq!(GRACEFUL_STOP_BUDGET, Duration::from_secs(8));
        assert!(GRACEFUL_STOP_BUDGET >= Duration::from_secs(6));
        assert_eq!(graceful_stop_action(Duration::from_secs(3), false), StopAction::Wait);
        assert_eq!(
            graceful_stop_action(Duration::from_secs(8), false),
            StopAction::ForceKill
        );
        assert_eq!(graceful_stop_action(Duration::ZERO, true), StopAction::Reaped);
        assert_eq!(
            graceful_stop_action(Duration::from_secs(8), true),
            StopAction::Reaped
        );
    }

    #[cfg(unix)]
    #[test]
    fn graceful_stop_closes_stdin_before_force_kill() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "trap '' TERM; printf ready; cat >/dev/null; exit 0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let mut ready = [0u8; 5];
        stdout.read_exact(&mut ready).unwrap();
        assert_eq!(&ready, b"ready");
        let started = Instant::now();
        let status = stop_child(&mut child).unwrap();
        assert!(status.success(), "{status}");
        assert!(
            started.elapsed() < Duration::from_secs(6),
            "stdin EOF should finish the child before the kill fallback"
        );
    }
}
