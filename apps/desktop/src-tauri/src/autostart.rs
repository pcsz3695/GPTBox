//! macOS 用户级开机自启、桌面偏好，以及关闭主窗口后的程序坞策略。
//!
//! LaunchAgent 只写入调用方给出的目录。系统 `launchctl` 仅在目录就是当前用户的
//! `~/Library/LaunchAgents` 且没有测试覆盖目录时才会调用，单元测试使用临时目录。

use crate::paths;
use crate::process_guard;
#[cfg(target_os = "macos")]
use crate::system::output_before;
use crate::system::user_error;
use serde::{Deserialize, Serialize};
use std::env;
use std::fs;
#[cfg(target_os = "macos")]
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const LAUNCH_AGENT_LABEL: &str = "local.omnibox.autostart";
pub const LAUNCH_AGENT_FILE: &str = "local.omnibox.autostart.plist";
pub const DESKTOP_PREFS_FILE: &str = "desktop-prefs.json";

static PREFS_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopPrefs {
    pub hide_dock_when_closed: bool,
    #[serde(rename = "autoOpenChatgpt", alias = "autoOpenAntigravity")]
    pub auto_open_chatgpt: bool,
    pub auto_check_updates: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            hide_dock_when_closed: true,
            auto_open_chatgpt: false,
            auto_check_updates: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchPreferences {
    pub launch_at_login: bool,
    #[serde(rename = "autoOpenChatgpt")]
    pub auto_open_chatgpt: bool,
    pub hide_dock_when_closed: bool,
    pub auto_check_updates: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticClipboard {
    pub text: String,
    pub copied: bool,
}

/// 主窗口不可见且用户保持「关闭后隐藏程序坞」时，应用应改为 Accessory。
pub fn dock_hides_when_workbench_closed(workbench_visible: bool, hide_when_closed: bool) -> bool {
    !workbench_visible && hide_when_closed
}

pub fn should_auto_open_chatgpt(enabled: bool, already_running: Option<bool>) -> bool {
    enabled && already_running == Some(false)
}

#[cfg(any(target_os = "macos", test))]
fn official_chatgpt_bundle(app_bundle: &str) -> bool {
    let path = Path::new(app_bundle);
    path.is_absolute()
        && !app_bundle.chars().any(|ch| ch.is_control())
        && path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("ChatGPT.app"))
}

/// 只接受已验签的官方 ChatGPT.app。裸应用名不能作为启动目标。
#[cfg(any(target_os = "macos", test))]
pub fn chatgpt_open_arguments(app_bundle: &str) -> Option<Vec<String>> {
    if !official_chatgpt_bundle(app_bundle) {
        return None;
    }
    Some(vec![
        "-a".to_string(),
        app_bundle.to_string(),
        "--args".to_string(),
        "--remote-debugging-address=127.0.0.1".to_string(),
        "--remote-debugging-port=0".to_string(),
    ])
}

#[cfg(any(target_os = "macos", test))]
pub fn chatgpt_autostart_arguments(
    should_open: bool,
    verified_bundle: Option<&str>,
) -> Option<Vec<String>> {
    if !should_open {
        return None;
    }
    chatgpt_open_arguments(verified_bundle?)
}

pub fn launch_program_arguments(executable: &str) -> Vec<String> {
    let path = Path::new(executable);
    let app_bundle = path.ancestors().find(|ancestor| {
        ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    });
    match app_bundle {
        Some(bundle) => vec![
            "/usr/bin/open".to_string(),
            "-a".to_string(),
            bundle.to_string_lossy().into_owned(),
        ],
        None => vec![executable.to_string()],
    }
}

pub fn render_launch_agent_plist(executable: &str) -> Result<String, String> {
    if executable.is_empty()
        || executable
            .chars()
            .any(|ch| ch.is_control() || ch == '\u{fffe}' || ch == '\u{ffff}')
    {
        return Err("GPTBox 程序路径无效，开机自启未更改".into());
    }
    let arguments = launch_program_arguments(executable)
        .into_iter()
        .map(|arg| format!("    <string>{}</string>", xml_escape(&arg)))
        .collect::<Vec<_>>()
        .join("\n");
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
"#,
        label = LAUNCH_AGENT_LABEL,
    ))
}

pub fn validate_launch_agent_plist(xml: &str, executable: &str) -> bool {
    if xml.len() > 65_536 || xml.to_ascii_lowercase().contains("<!entity") {
        return false;
    }
    if !key_string_is(xml, "Label", LAUNCH_AGENT_LABEL) || !key_is_true(xml, "RunAtLoad") {
        return false;
    }
    launch_program_arguments(executable)
        .into_iter()
        .all(|arg| xml.contains(&format!("<string>{}</string>", xml_escape(&arg))))
}

pub fn load_desktop_prefs(data_dir: &Path) -> DesktopPrefs {
    let path = data_dir.join(DESKTOP_PREFS_FILE);
    let Ok(raw) = fs::read(&path) else {
        return DesktopPrefs::default();
    };
    if raw.len() > 65_536 {
        return DesktopPrefs::default();
    }
    serde_json::from_slice(&raw).unwrap_or_default()
}

pub fn save_desktop_prefs(data_dir: &Path, prefs: &DesktopPrefs) -> Result<(), String> {
    let mut body = serde_json::to_vec_pretty(prefs)
        .map_err(|err| user_error("桌面设置暂时无法保存，请稍候再试", err))?;
    body.push(b'\n');
    paths::atomic_write_private_file(&data_dir.join(DESKTOP_PREFS_FILE), &body)
}

pub fn write_launch_agent(dir: &Path, enabled: bool, executable: &Path) -> Result<(), String> {
    if dir
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err("开机自启目录无效，未更改登录项".into());
    }
    let path = dir.join(LAUNCH_AGENT_FILE);
    if !enabled {
        return remove_our_launch_agent(&path);
    }
    if fs::symlink_metadata(dir).is_ok_and(|meta| !meta.is_dir()) {
        return Err("开机自启目录不可用，未更改登录项".into());
    }
    fs::create_dir_all(dir)
        .map_err(|err| user_error("无法准备开机自启目录，请检查个人文件夹是否可写", err))?;
    let executable = executable.to_string_lossy();
    let plist = render_launch_agent_plist(&executable)?;
    if !validate_launch_agent_plist(&plist, &executable) {
        return Err("开机自启文件没有通过校验，未更改登录项".into());
    }
    paths::atomic_write_private_file(&path, plist.as_bytes())
}

pub fn launch_agent_enabled(dir: &Path) -> bool {
    let path = dir.join(LAUNCH_AGENT_FILE);
    let Ok(meta) = fs::symlink_metadata(&path) else {
        return false;
    };
    if !meta.is_file() || meta.len() > 65_536 {
        return false;
    }
    fs::read_to_string(&path).is_ok_and(|xml| {
        key_string_is(&xml, "Label", LAUNCH_AGENT_LABEL) && key_is_true(&xml, "RunAtLoad")
    })
}

pub fn format_environment_diagnostics(fields: &DiagnosticFields) -> String {
    if fields.os == "windows" {
        return format!(
            "GPTBox {}\n系统: windows {}\n构建: {}\n数据目录: {}\n启动时打开 ChatGPT: {}\n自动检查更新: {}\n",
            fields.version,
            fields.arch,
            fields.build,
            if fields.custom_data_dir { "自定义" } else { "本机默认" },
            yes_no(fields.auto_open_chatgpt),
            yes_no(fields.auto_check_updates),
        );
    }
    format!(
        "GPTBox {version}\n系统: {os} {arch}\n构建: {build}\n数据目录: {data_dir}\n开机自启: {login}\n启动时打开 ChatGPT: {chatgpt}\n关闭窗口时隐藏程序坞: {dock}\n自动检查更新: {updates}\n",
        version = fields.version,
        os = fields.os,
        arch = fields.arch,
        build = fields.build,
        data_dir = if fields.custom_data_dir { "自定义" } else { "本机默认" },
        login = yes_no(fields.launch_at_login),
        chatgpt = yes_no(fields.auto_open_chatgpt),
        dock = yes_no(fields.hide_dock_when_closed),
        updates = yes_no(fields.auto_check_updates),
    )
}

#[derive(Debug, Clone)]
pub struct DiagnosticFields {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub build: String,
    pub custom_data_dir: bool,
    pub launch_at_login: bool,
    pub auto_open_chatgpt: bool,
    pub hide_dock_when_closed: bool,
    pub auto_check_updates: bool,
}

pub fn sync_activation_policy(app: &AppHandle, workbench_visible: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if dock_hides_when_workbench_closed(workbench_visible, hide_dock_pref()) {
            tauri::ActivationPolicy::Accessory
        } else {
            tauri::ActivationPolicy::Regular
        };
        if let Err(err) = app.set_activation_policy(policy) {
            eprintln!("GPTBox: 暂时无法调整程序坞显示 ({err})");
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, workbench_visible);
    }
}

pub fn on_app_ready(app: &AppHandle) {
    let visible = app
        .get_webview_window("workbench")
        .is_some_and(|window| window.is_visible().unwrap_or(true));
    sync_activation_policy(app, visible);
    tauri::async_runtime::spawn_blocking(|| {
        if let Err(err) = auto_open_chatgpt_if_enabled() {
            eprintln!("GPTBox: {err}");
        }
    });
}

#[tauri::command]
pub fn get_launch_preferences() -> Result<LaunchPreferences, String> {
    let data = paths::ensure_gptbox_private_data_dir()?;
    let agents = launch_agents_dir()?;
    Ok(assemble(
        &load_desktop_prefs(&data),
        launch_agent_enabled(&agents),
    ))
}

#[tauri::command]
pub fn set_launch_at_login(enabled: bool) -> Result<LaunchPreferences, String> {
    if cfg!(windows) {
        return Err("Windows 版暂未提供登录时启动设置".into());
    }
    let data = paths::ensure_gptbox_private_data_dir()?;
    let agents = launch_agents_dir()?;
    let executable = env::current_exe()
        .map_err(|err| user_error("暂时无法定位 GPTBox 程序，开机自启未更改", err))?;
    write_launch_agent(&agents, enabled, &executable)?;
    if manages_system_launchd(&agents) {
        if let Err(err) = reconcile_launchd(&agents, enabled) {
            if enabled {
                let _ = remove_our_launch_agent(&agents.join(LAUNCH_AGENT_FILE));
            }
            return Err(err);
        }
    }
    Ok(assemble(
        &load_desktop_prefs(&data),
        launch_agent_enabled(&agents),
    ))
}

#[tauri::command]
pub fn set_auto_open_chatgpt(enabled: bool) -> Result<LaunchPreferences, String> {
    mutate_prefs(|prefs| prefs.auto_open_chatgpt = enabled)
}

/// 兼容旧调用方的转发别名。
#[tauri::command]
pub fn set_auto_open_antigravity(enabled: bool) -> Result<LaunchPreferences, String> {
    set_auto_open_chatgpt(enabled)
}

#[tauri::command]
pub fn set_hide_dock_when_closed(
    app: AppHandle,
    enabled: bool,
) -> Result<LaunchPreferences, String> {
    let prefs = mutate_prefs(|prefs| prefs.hide_dock_when_closed = enabled)?;
    let visible = app
        .get_webview_window("workbench")
        .is_some_and(|window| window.is_visible().unwrap_or(true));
    sync_activation_policy(&app, visible);
    Ok(prefs)
}

#[tauri::command]
pub fn set_auto_check_updates(enabled: bool) -> Result<LaunchPreferences, String> {
    mutate_prefs(|prefs| prefs.auto_check_updates = enabled)
}

#[tauri::command]
pub fn copy_environment_diagnostics(app: AppHandle) -> Result<DiagnosticClipboard, String> {
    let data = paths::ensure_gptbox_private_data_dir()?;
    let prefs = load_desktop_prefs(&data);
    let agents = launch_agents_dir().unwrap_or_else(|_| PathBuf::new());
    let text = format_environment_diagnostics(&DiagnosticFields {
        version: app.package_info().version.to_string(),
        os: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        build: build_label(),
        custom_data_dir: crate::system::app_var("DATA_DIR").is_ok_and(|value| !value.trim().is_empty()),
        launch_at_login: launch_agent_enabled(&agents),
        auto_open_chatgpt: prefs.auto_open_chatgpt,
        hide_dock_when_closed: prefs.hide_dock_when_closed,
        auto_check_updates: prefs.auto_check_updates,
    });
    let copied = copy_text_to_clipboard(&text).is_ok();
    Ok(DiagnosticClipboard { text, copied })
}

fn mutate_prefs(mutate: impl FnOnce(&mut DesktopPrefs)) -> Result<LaunchPreferences, String> {
    let _guard = PREFS_LOCK
        .lock()
        .map_err(|_| "设置暂时无法保存，请稍候再试".to_string())?;
    let data = paths::ensure_gptbox_private_data_dir()?;
    let mut prefs = load_desktop_prefs(&data);
    mutate(&mut prefs);
    save_desktop_prefs(&data, &prefs)?;
    let agents = launch_agents_dir()?;
    Ok(assemble(&prefs, launch_agent_enabled(&agents)))
}

fn assemble(prefs: &DesktopPrefs, launch_at_login: bool) -> LaunchPreferences {
    LaunchPreferences {
        launch_at_login,
        auto_open_chatgpt: prefs.auto_open_chatgpt,
        hide_dock_when_closed: prefs.hide_dock_when_closed,
        auto_check_updates: prefs.auto_check_updates,
    }
}

fn hide_dock_pref() -> bool {
    paths::ensure_gptbox_private_data_dir()
        .map(|dir| load_desktop_prefs(&dir).hide_dock_when_closed)
        .unwrap_or(true)
}

fn launch_agents_dir() -> Result<PathBuf, String> {
    if let Some(override_dir) = crate::system::app_var_os("LAUNCH_AGENTS_DIR") {
        if !override_dir.is_empty() {
            return Ok(PathBuf::from(override_dir));
        }
    }
    default_launch_agents_dir()
}

fn default_launch_agents_dir() -> Result<PathBuf, String> {
    let home = paths::user_home_dir()
        .ok_or_else(|| "找不到当前账户的个人文件夹，开机自启未更改".to_string())?;
    Ok(home.join("Library").join("LaunchAgents"))
}

fn manages_system_launchd(dir: &Path) -> bool {
    if crate::system::app_var_os("LAUNCH_AGENTS_DIR").is_some_and(|value| !value.is_empty()) {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        default_launch_agents_dir().is_ok_and(|default| default == dir)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = dir;
        false
    }
}

fn reconcile_launchd(dir: &Path, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let domain = format!("gui/{}", current_uid());
        let plist = dir.join(LAUNCH_AGENT_FILE);
        let _ = launchctl(&["bootout", &domain, &plist.to_string_lossy()]);
        if !enabled {
            return Ok(());
        }
        launchctl(&["bootstrap", &domain, &plist.to_string_lossy()])
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (dir, enabled);
        Err("开机自启目前只在 macOS 上可用".into())
    }
}

#[cfg(target_os = "macos")]
fn launchctl(args: &[&str]) -> Result<(), String> {
    let output = output_before(
        Command::new("/bin/launchctl").args(args),
        Instant::now() + Duration::from_secs(5),
    )
    .map_err(|err| user_error("开机自启暂时无法更新，请稍候再试", err))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(user_error(
            "开机自启暂时无法更新，请稍候再试",
            String::from_utf8_lossy(&output.stderr),
        ))
    }
}

#[cfg(target_os = "macos")]
fn current_uid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    unsafe { getuid() }
}

fn remove_our_launch_agent(path: &Path) -> Result<(), String> {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return Ok(());
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("开机自启文件不是 GPTBox 自己的登录项，未删除".into());
    }
    if meta.len() > 65_536 {
        return Err("开机自启文件无法识别，未删除".into());
    }
    let xml =
        fs::read_to_string(path).map_err(|err| user_error("无法读取开机自启文件，未删除", err))?;
    if !key_string_is(&xml, "Label", LAUNCH_AGENT_LABEL) {
        return Err("开机自启文件不是 GPTBox 的登录项，未删除".into());
    }
    fs::remove_file(path).map_err(|err| user_error("暂时无法关闭开机自启，请稍候再试", err))
}

/// 复用 `process_guard` 官方 OpenAI 签名校验与进程快照链路，在未运行时带回环 CDP 参数安全拉起 ChatGPT.app。
pub fn auto_open_chatgpt_if_enabled() -> Result<(), String> {
    let data = paths::ensure_gptbox_private_data_dir()?;
    let prefs = load_desktop_prefs(&data);
    if !should_auto_open_chatgpt(prefs.auto_open_chatgpt, Some(false)) {
        return Ok(());
    }
    if let Err(err) = process_guard::auto_open_verified_chatgpt_if_absent() {
        eprintln!("GPTBox: 未能自动打开 ChatGPT ({err})");
    }
    Ok(())
}

fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut child = Command::new("/usr/bin/pbcopy")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| user_error("暂时无法复制诊断信息，请稍候再试", err))?;
        {
            let stdin = child
                .stdin
                .as_mut()
                .ok_or_else(|| "暂时无法复制诊断信息，请稍候再试".to_string())?;
            stdin
                .write_all(text.as_bytes())
                .map_err(|err| user_error("暂时无法复制诊断信息，请稍候再试", err))?;
        }
        child.stdin.take();
        let status = child
            .wait()
            .map_err(|err| user_error("暂时无法复制诊断信息，请稍候再试", err))?;
        if status.success() {
            Ok(())
        } else {
            Err("暂时无法复制诊断信息，请稍候再试".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = text;
        Err("复制诊断信息目前在这个系统上不可用".into())
    }
}

fn build_label() -> String {
    if cfg!(debug_assertions) {
        "debug".to_string()
    } else {
        "release".to_string()
    }
}

fn yes_no(enabled: bool) -> &'static str {
    if enabled {
        "开启"
    } else {
        "关闭"
    }
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn key_string_is(xml: &str, key: &str, expected: &str) -> bool {
    let Some(window) = value_window(xml, key, 160) else {
        return false;
    };
    window.contains(&format!("<string>{}</string>", xml_escape(expected)))
}

fn key_is_true(xml: &str, key: &str) -> bool {
    value_window(xml, key, 48)
        .is_some_and(|window| window.contains("<true/>") && !window.contains("<false/>"))
}

fn value_window<'a>(xml: &'a str, key: &str, len: usize) -> Option<&'a str> {
    let marker = format!("<key>{key}</key>");
    let index = xml.find(&marker)? + marker.len();
    let rest = xml.get(index..)?;
    Some(&rest[..rest.len().min(len)])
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
            let root = env::temp_dir().join(format!(
                "gptbox-autostart-{}-{nonce}",
                std::process::id()
            ));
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
    fn dock_policy_is_accessory_only_after_the_workbench_closes() {
        assert!(dock_hides_when_workbench_closed(false, true));
        assert!(!dock_hides_when_workbench_closed(true, true));
        assert!(!dock_hides_when_workbench_closed(false, false));
        assert!(!dock_hides_when_workbench_closed(true, false));
    }

    #[test]
    fn prefs_serialize_auto_open_chatgpt_and_accept_legacy_antigravity_alias() {
        let scratch = Scratch::new();
        assert_eq!(load_desktop_prefs(&scratch.0), DesktopPrefs::default());
        fs::write(scratch.0.join(DESKTOP_PREFS_FILE), "{").unwrap();
        assert!(load_desktop_prefs(&scratch.0).hide_dock_when_closed);

        // Legacy desktop-prefs.json compatibility via alias
        fs::write(
            scratch.0.join(DESKTOP_PREFS_FILE),
            r#"{"autoOpenAntigravity":true}"#,
        )
        .unwrap();
        let legacy = load_desktop_prefs(&scratch.0);
        assert!(legacy.auto_open_chatgpt);
        assert!(legacy.hide_dock_when_closed);
        assert!(legacy.auto_check_updates);

        // Canonical autoOpenChatgpt persistence
        save_desktop_prefs(
            &scratch.0,
            &DesktopPrefs {
                hide_dock_when_closed: false,
                auto_open_chatgpt: true,
                auto_check_updates: true,
            },
        )
        .unwrap();
        let raw = fs::read_to_string(scratch.0.join(DESKTOP_PREFS_FILE)).unwrap();
        assert!(raw.contains(r#""autoOpenChatgpt": true"#), "{raw}");
        assert!(!raw.contains("autoOpenAntigravity"), "{raw}");
        let reloaded = load_desktop_prefs(&scratch.0);
        assert!(reloaded.auto_open_chatgpt);
        assert!(!reloaded.hide_dock_when_closed);

        let assembled = serde_json::to_string(&assemble(&reloaded, true)).unwrap();
        assert!(assembled.contains(r#""autoOpenChatgpt":true"#), "{assembled}");
        assert!(!assembled.contains("autoOpenAntigravity"), "{assembled}");
    }

    #[test]
    fn launch_agent_plist_roundtrip_escapes_paths_and_rejects_tampering() {
        let bundled = "/Applications/GPTBox.app/Contents/MacOS/gptbox";
        let xml = render_launch_agent_plist(bundled).unwrap();
        assert!(validate_launch_agent_plist(&xml, bundled));
        assert!(xml.contains("<string>/Applications/GPTBox.app</string>"));
        assert!(xml.contains("<string>/usr/bin/open</string>"));
        assert!(!xml.contains("Contents/MacOS"));
        assert!(!validate_launch_agent_plist(
            &xml.replace(LAUNCH_AGENT_LABEL, "com.example.other"),
            bundled
        ));
        assert!(!validate_launch_agent_plist(
            &xml.replace("<true/>", "<false/>"),
            bundled
        ));
        assert!(!validate_launch_agent_plist(
            &xml.replace("<string>/usr/bin/open</string>", "<string>/tmp/open</string>"),
            bundled
        ));

        let bare = "/tmp/gptbox-desktop";
        let bare_xml = render_launch_agent_plist(bare).unwrap();
        assert!(bare_xml.contains("<string>/tmp/gptbox-desktop</string>"));
        assert!(!bare_xml.contains("/usr/bin/open"));
        assert!(validate_launch_agent_plist(&bare_xml, bare));

        let awkward = "/tmp/GPT<Box>&Co.app/Contents/MacOS/bin";
        let escaped = render_launch_agent_plist(awkward).unwrap();
        assert!(!escaped.contains("<Box>"));
        assert!(escaped.contains("/tmp/GPT&lt;Box&gt;&amp;Co.app"));
        assert!(validate_launch_agent_plist(&escaped, awkward));
        assert!(render_launch_agent_plist("/tmp/bad\npath").is_err());
        assert!(!validate_launch_agent_plist(
            "<!ENTITY x \"&x;&x;\">",
            bundled
        ));
    }

    #[test]
    fn login_item_files_stay_inside_the_scratch_directory() {
        let scratch = Scratch::new();
        let unrelated = scratch.0.join("com.example.agent.plist");
        fs::write(&unrelated, "leave-me").unwrap();
        let executable = Path::new("/Applications/GPTBox.app/Contents/MacOS/gptbox");
        write_launch_agent(&scratch.0, true, executable).unwrap();
        let plist = scratch.0.join(LAUNCH_AGENT_FILE);
        assert!(plist.is_file());
        assert!(launch_agent_enabled(&scratch.0));
        assert_eq!(fs::read_to_string(&unrelated).unwrap(), "leave-me");
        assert_eq!(plist.parent().unwrap(), scratch.0.as_path());

        let foreign = scratch.0.join("foreign");
        fs::create_dir_all(&foreign).unwrap();
        let foreign_plist = foreign.join(LAUNCH_AGENT_FILE);
        fs::write(&foreign_plist, "<plist><string>com.example.other</string></plist>").unwrap();
        assert!(write_launch_agent(&foreign, false, executable).is_err());
        assert!(foreign_plist.exists());

        write_launch_agent(&scratch.0, false, executable).unwrap();
        assert!(!plist.exists());
        assert!(!launch_agent_enabled(&scratch.0));
        assert!(unrelated.exists());
    }

    #[test]
    fn autolaunch_waits_until_chatgpt_is_confirmed_absent() {
        assert!(!should_auto_open_chatgpt(false, Some(false)));
        assert!(!should_auto_open_chatgpt(true, Some(true)));
        assert!(!should_auto_open_chatgpt(true, None));
        assert!(should_auto_open_chatgpt(true, Some(false)));
        let args = chatgpt_open_arguments("/Applications/ChatGPT.app").unwrap();
        assert_eq!(args[0], "-a");
        assert_eq!(args[1], "/Applications/ChatGPT.app");
        assert!(args.iter().any(|arg| arg == "--remote-debugging-port=0"));
        assert!(args
            .iter()
            .any(|arg| arg == "--remote-debugging-address=127.0.0.1"));
        assert!(chatgpt_open_arguments("ChatGPT").is_none());
        assert!(chatgpt_open_arguments("").is_none());
        assert!(chatgpt_open_arguments("/tmp/ChatGPT").is_none());
        assert!(chatgpt_open_arguments("/Applications/Antigravity.app").is_none());
        assert!(chatgpt_autostart_arguments(false, Some("/Applications/ChatGPT.app")).is_none());
        assert!(chatgpt_autostart_arguments(true, None).is_none());
        assert!(chatgpt_autostart_arguments(true, Some("ChatGPT")).is_none());
        let launched =
            chatgpt_autostart_arguments(true, Some("/Applications/ChatGPT.app")).unwrap();
        assert_eq!(launched[1], "/Applications/ChatGPT.app");
        assert!(!launched.iter().any(|arg| arg == "ChatGPT"));
    }

    #[test]
    fn diagnostics_list_preferences_without_adding_secrets() {
        let mut fields = DiagnosticFields {
            version: "0.1.0".into(),
            os: "macos".into(),
            arch: "aarch64".into(),
            build: "debug".into(),
            custom_data_dir: false,
            launch_at_login: false,
            auto_open_chatgpt: true,
            hide_dock_when_closed: true,
            auto_check_updates: true,
        };
        let text = format_environment_diagnostics(&fields);
        assert!(text.contains("GPTBox 0.1.0"));
        assert!(text.lines().any(|line| line == "数据目录: 本机默认"));
        assert!(text.contains("启动时打开 ChatGPT: 开启"));
        assert!(text.contains("关闭窗口时隐藏程序坞: 开启"));
        assert!(!text.contains("Antigravity"));
        assert!(!text.to_ascii_lowercase().contains("token"));
        fields.custom_data_dir = true;
        let custom = format_environment_diagnostics(&fields);
        assert_eq!(custom, text.replace("本机默认", "自定义"));
        assert!(!custom.contains('/'));
        assert!(!custom.contains('\\'));
        fields.os = "windows".into();
        let windows = format_environment_diagnostics(&fields);
        assert!(windows.contains("启动时打开 ChatGPT: 开启"));
        assert!(!windows.contains("程序坞") && !windows.contains("开机自启"));
    }
}
