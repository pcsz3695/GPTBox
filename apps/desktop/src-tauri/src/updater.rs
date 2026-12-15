//! 版本检查骨架：超时拉取发布元数据、严格 semver、SHA-256 校验，网络失败时保持离线提示。
//! 这里只读取发布说明，不下载、不安装更新包。

use crate::paths;
use crate::system::{output_before, user_error};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::env;
use std::process::Command;
use std::time::{Duration, Instant};

const DEFAULT_RELEASE_FEED: &str = "https://api.github.com/repos/pcsz3695/GPTBox/releases/latest";
const FETCH_TIMEOUT: Duration = Duration::from_secs(8);
const GITHUB_HOST: &str = "github.com";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppMetadata {
    pub name: String,
    pub version: String,
    pub arch: String,
    pub os: String,
    pub data_dir: String,
    pub build: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: String,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub release_url: Option<String>,
    pub notes: Option<String>,
    pub sha256: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
}

pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let version = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let mut parts = version.split('.');
    let major = numeric_component(parts.next()?)?;
    let minor = numeric_component(parts.next()?)?;
    let patch = numeric_component(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer {
        major,
        minor,
        patch,
    })
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn verify_sha256_hex(bytes: &[u8], expected: &str) -> Result<bool, String> {
    let digest = expected.trim();
    let digest = digest
        .strip_prefix("sha256:")
        .or_else(|| digest.strip_prefix("SHA256:"))
        .unwrap_or(digest)
        .trim();
    if digest.len() != 64 || !digest.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("校验值不是有效的 SHA-256".into());
    }
    Ok(sha256_hex(bytes).eq_ignore_ascii_case(digest))
}

pub fn is_allowed_update_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    if rest.is_empty()
        || url
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        || rest.contains('@')
        || rest.contains('\\')
    {
        return false;
    }
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("").trim();
    let host = host.trim_matches(|ch| ch == '[' || ch == ']');
    if host.is_empty()
        || host.eq_ignore_ascii_case("localhost")
        || host.parse::<std::net::IpAddr>().is_ok()
        || host.ends_with('.')
        || host
            .rsplit('.')
            .next()
            .is_some_and(|suffix| suffix.eq_ignore_ascii_case("local"))
    {
        return false;
    }
    host.contains('.')
}

pub fn interpret_release_metadata(current: &str, body: &str) -> UpdateCheckResult {
    let current_version = current.trim().to_string();
    let Some(current_semver) = parse_semver(&current_version) else {
        return result(
            "invalid",
            current_version,
            None,
            None,
            None,
            None,
            "当前版本号无法识别，已停止这次检查。",
        );
    };
    if body.len() > 262_144 {
        return result(
            "invalid",
            current_version,
            None,
            None,
            None,
            None,
            "更新信息过长，已忽略这次结果。",
        );
    };
    let Ok(value) = serde_json::from_str::<Value>(body) else {
        return result(
            "invalid",
            current_version,
            None,
            None,
            None,
            None,
            "更新信息无法读取，已忽略这次结果。",
        );
    };
    let Some(raw_version) = value
        .get("tag_name")
        .or_else(|| value.get("version"))
        .and_then(Value::as_str)
    else {
        return result(
            "invalid",
            current_version,
            None,
            None,
            None,
            None,
            "没有读到可用的版本号，请稍后再试。",
        );
    };
    let Some(latest) = parse_semver(raw_version) else {
        return result(
            "invalid",
            current_version,
            None,
            None,
            None,
            None,
            "更新信息里的版本号无法识别，已忽略这次结果。",
        );
    };
    let latest_label = format!("{}.{}.{}", latest.major, latest.minor, latest.patch);
    let release_url = value
        .get("html_url")
        .or_else(|| value.get("url"))
        .and_then(Value::as_str)
        .filter(|url| is_allowed_update_url(url))
        .map(str::to_string);
    let notes = value
        .get("body")
        .or_else(|| value.get("notes"))
        .and_then(Value::as_str)
        .map(sanitize_note)
        .filter(|note| !note.is_empty());
    let sha256 = extract_sha256(&value);
    if sha256.is_err() {
        return result(
            "invalid",
            current_version,
            Some(latest_label),
            release_url,
            notes,
            None,
            "更新信息里的 SHA-256 校验值无效，已忽略这次结果。",
        );
    }
    let sha256 = sha256.ok().flatten();
    if latest > current_semver {
        let mut message = format!("发现新版本 {latest_label}。当前版本仍可继续使用。");
        if release_url.is_some() {
            message.push_str("发布页链接已附在结果中。");
        }
        result(
            "update_available",
            current_version,
            Some(latest_label),
            release_url,
            notes,
            sha256,
            &message,
        )
    } else {
        result(
            "up_to_date",
            current_version,
            Some(latest_label),
            release_url,
            notes,
            sha256,
            "当前已是最新版本。",
        )
    }
}

pub fn update_result_from_fetch(
    current: &str,
    fetch: Result<String, String>,
) -> UpdateCheckResult {
    match fetch {
        Ok(body) => interpret_release_metadata(current, &body),
        Err(_) => offline(current),
    }
}

pub fn offline(current: &str) -> UpdateCheckResult {
    result(
        "offline",
        current.to_string(),
        None,
        None,
        None,
        None,
        "暂时无法获取更新信息，当前版本可以继续使用。请检查网络后再试。",
    )
}

#[tauri::command]
pub fn get_app_metadata(app: tauri::AppHandle) -> Result<AppMetadata, String> {
    let data_dir = paths::ensure_gptbox_private_data_dir()?;
    Ok(AppMetadata {
        name: "GPTBox".to_string(),
        version: app.package_info().version.to_string(),
        arch: env::consts::ARCH.to_string(),
        os: env::consts::OS.to_string(),
        data_dir: data_dir.to_string_lossy().into_owned(),
        build: if cfg!(debug_assertions) {
            "debug".to_string()
        } else {
            "release".to_string()
        },
    })
}

#[tauri::command]
pub async fn check_for_updates(app: tauri::AppHandle) -> Result<UpdateCheckResult, String> {
    let current = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || Ok(perform_update_check(&current)))
        .await
        .map_err(|err| user_error("更新检查中断，请稍候再试", err))?
}

#[tauri::command]
pub async fn open_data_dir() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(open_data_dir_blocking)
        .await
        .map_err(|err| user_error("暂时无法打开数据文件夹，请稍候再试", err))?
}

/// 仅放行公开 HTTPS GitHub Releases 页面，已彻底移除 Google OAuth 与 Gemini 外部链接白名单。
pub fn is_allowed_external_url(url: &str) -> bool {
    let url = url.trim();
    if url.is_empty()
        || url.contains('\\')
        || url.chars().any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty()
        || authority.contains('@')
        || authority.contains(':')
        || !authority.eq_ignore_ascii_case(GITHUB_HOST)
    {
        return false;
    }
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.host_str() != Some(GITHUB_HOST)
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return false;
    }
    let segments: Vec<&str> = parsed
        .path()
        .split('/')
        .filter(|part| !part.is_empty())
        .collect();
    segments.len() >= 3
        && segments[2] == "releases"
        && segments
            .iter()
            .all(|seg| *seg != "." && *seg != ".." && !seg.is_empty())
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim().to_string();
    if !is_allowed_external_url(&trimmed) {
        return Err("不支持打开该外部链接".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || open_external_url_blocking(&trimmed))
        .await
        .map_err(|err| user_error("暂时无法打开浏览器页面，请稍候再试", err))?
}

fn open_external_url_blocking(url: &str) -> Result<(), String> {
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("/usr/bin/open", vec![url])
    } else if cfg!(target_os = "windows") {
        ("explorer", vec![url])
    } else {
        ("xdg-open", vec![url])
    };
    let output = output_before(
        Command::new(program).args(&args),
        Instant::now() + Duration::from_secs(5),
    )
    .map_err(|err| user_error("暂时无法打开浏览器页面，请稍候再试", err))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(user_error(
            "暂时无法打开浏览器页面，请稍候再试",
            String::from_utf8_lossy(&output.stderr),
        ))
    }
}

pub fn file_manager_command(path: &std::path::Path) -> (&'static str, Vec<String>) {
    let target = path.to_string_lossy().into_owned();
    if cfg!(target_os = "macos") {
        ("/usr/bin/open", vec![target])
    } else if cfg!(target_os = "windows") {
        ("explorer", vec![target])
    } else {
        ("xdg-open", vec![target])
    }
}

fn open_data_dir_blocking() -> Result<(), String> {
    let dir = paths::ensure_gptbox_private_data_dir()?;
    let (program, args) = file_manager_command(&dir);
    let output = output_before(
        Command::new(program).args(&args),
        Instant::now() + Duration::from_secs(5),
    )
    .map_err(|err| user_error("暂时无法打开数据文件夹，请稍候再试", err))?;
    if output.status.success() {
        Ok(())
    } else {
        Err(user_error(
            "暂时无法打开数据文件夹，请稍候再试",
            String::from_utf8_lossy(&output.stderr),
        ))
    }
}

fn perform_update_check(current: &str) -> UpdateCheckResult {
    let url = match configured_feed_url() {
        Ok(url) => url,
        Err(message) => {
            return result(
                "invalid",
                current.to_string(),
                None,
                None,
                None,
                None,
                &message,
            );
        }
    };
    update_result_from_fetch(current, fetch_release_metadata(&url))
}

fn configured_feed_url() -> Result<String, String> {
    let configured = crate::system::app_var("UPDATE_FEED_URL").ok();
    let url = configured
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_RELEASE_FEED);
    if is_trusted_feed_url(url) {
        Ok(url.to_string())
    } else {
        Err("更新地址不受信任，已停止这次检查。".into())
    }
}

fn fetch_release_metadata(url: &str) -> Result<String, String> {
    if !is_trusted_feed_url(url) {
        return Err("更新地址不受信任".into());
    }
    let program = if cfg!(target_os = "windows") {
        "curl"
    } else {
        "/usr/bin/curl"
    };
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = output_before(
        command.args([
            "--fail",
            "--silent",
            "--show-error",
            "--max-redirs",
            "3",
            "--proto",
            "=https",
            "--tlsv1.2",
            "--max-time",
            "8",
            "--connect-timeout",
            "4",
            "--max-filesize",
            "262144",
            "-A",
            "GPTBox-Updater",
            "-H",
            "Accept: application/json",
            url,
        ]),
        Instant::now() + FETCH_TIMEOUT + Duration::from_secs(2),
    )
    .map_err(|err| {
        eprintln!("GPTBox: 更新检查没有完成 ({err})");
        "offline".to_string()
    })?;
    if !output.status.success() {
        eprintln!(
            "GPTBox: 更新服务没有返回可用结果 ({})",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        return Err("offline".into());
    }
    String::from_utf8(output.stdout).map_err(|_| "invalid".into())
}

fn extract_sha256(value: &Value) -> Result<Option<String>, ()> {
    if let Some(direct) = value.get("sha256").and_then(Value::as_str) {
        return normalize_sha256(direct).map(Some);
    }
    let Some(assets) = value.get("assets").and_then(Value::as_array) else {
        return Ok(None);
    };
    asset_sha256(assets, env::consts::OS, env::consts::ARCH)
}

// A release can contain two architectures, a portable archive and a checksum
// file. Only associate the primary installer for this machine with the update.
fn asset_sha256(assets: &[Value], os: &str, arch: &str) -> Result<Option<String>, ()> {
    let suffixes: &[&str] = match (os, arch) {
        ("windows", "x86_64") => &["-windows-x64-setup.exe"],
        ("macos", "aarch64") => &["-macos-arm64.zip", "-macos-arm64.dmg"],
        ("macos", "x86_64") => &["-macos-x64.zip", "-macos-x64.dmg"],
        _ => return Ok(None),
    };
    for suffix in suffixes {
        if let Some(asset) = assets.iter().find(|asset| {
            asset
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| {
                    let name = name.to_ascii_lowercase();
                    name.starts_with("gptbox-") && name.ends_with(suffix)
                })
        }) {
            return asset
                .get("digest")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(normalize_sha256)
                .transpose();
        }
    }
    Ok(None)
}

fn normalize_sha256(raw: &str) -> Result<String, ()> {
    verify_sha256_hex(&[], raw).map_err(|_| ())?;
    let digest = raw.trim();
    let digest = digest
        .strip_prefix("sha256:")
        .or_else(|| digest.strip_prefix("SHA256:"))
        .unwrap_or(digest)
        .trim();
    Ok(digest.to_ascii_lowercase())
}

fn numeric_component(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    if part.len() > 1 && part.starts_with('0') {
        return None;
    }
    part.parse().ok()
}

fn sanitize_note(raw: &str) -> String {
    raw.chars()
        .filter(|ch| *ch == '\n' || *ch == '\t' || !ch.is_control())
        .take(500)
        .collect()
}

fn result(
    status: &str,
    current_version: String,
    latest_version: Option<String>,
    release_url: Option<String>,
    notes: Option<String>,
    sha256: Option<String>,
    message: &str,
) -> UpdateCheckResult {
    UpdateCheckResult {
        status: status.to_string(),
        current_version,
        latest_version,
        release_url,
        notes,
        sha256,
        message: message.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "tag_name": "v0.2.0",
      "html_url": "https://github.com/pcsz3695/GPTBox/releases/tag/v0.2.0",
      "body": "修复菜单\n<script>alert(1)</script>",
      "sha256": "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    }"#;

    #[test]
    fn windows_release_digest_uses_the_matching_installer_only() {
        let win = sha256_hex(b"win");
        let mac = sha256_hex(b"mac");
        let assets = [
            serde_json::json!({"name":"SHA256SUMS.txt","digest":"invalid"}),
            serde_json::json!({"name":"GPTBox-v0.1.1-Windows-x64-Portable.zip","digest":"invalid"}),
            serde_json::json!({"name":"GPTBox-v0.1.1-macOS-arm64.zip","digest":mac}),
            serde_json::json!({"name":"GPTBox-v0.1.1-Windows-x64-Setup.exe","digest":win}),
        ];
        assert_eq!(asset_sha256(&assets, "windows", "x86_64"), Ok(Some(win)));
        assert_eq!(asset_sha256(&assets, "macos", "aarch64"), Ok(Some(mac)));
        assert_eq!(asset_sha256(&assets, "macos", "x86_64"), Ok(None));
        assert_eq!(asset_sha256(&assets[..3], "windows", "x86_64"), Ok(None));
        let bad =
            [serde_json::json!({"name":"GPTBox-v0.1.1-Windows-x64-Setup.exe","digest":"bad"})];
        assert_eq!(asset_sha256(&bad, "windows", "x86_64"), Err(()));
    }

    #[test]
    fn semver_accepts_only_three_numeric_components() {
        assert_eq!(
            parse_semver("v1.2.3"),
            Some(SemVer {
                major: 1,
                minor: 2,
                patch: 3
            })
        );
        assert_eq!(
            parse_semver("0.1.0"),
            Some(SemVer {
                major: 0,
                minor: 1,
                patch: 0
            })
        );
        for rejected in [
            "1.2",
            "1",
            "01.2.3",
            "1.2.3-beta",
            "1.2.3+build",
            "v1.2.3-rc.1",
            "latest",
            "",
        ] {
            assert_eq!(parse_semver(rejected), None, "{rejected}");
        }
        assert!(parse_semver("0.2.0") > parse_semver("0.1.9"));
    }

    #[test]
    fn sha256_matches_the_known_abc_vector_and_rejects_malformed_digests() {
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(verify_sha256_hex(b"abc", digest).unwrap());
        assert!(verify_sha256_hex(b"abc", &format!("sha256:{digest}")).unwrap());
        assert!(!verify_sha256_hex(b"abcd", digest).unwrap());
        assert!(verify_sha256_hex(b"abc", "abc").is_err());
        assert!(verify_sha256_hex(b"abc", &"g".repeat(64)).is_err());
    }

    #[test]
    fn release_metadata_reports_a_newer_version_and_keeps_the_checksum() {
        let update = interpret_release_metadata("0.1.0", SAMPLE);
        assert_eq!(update.status, "update_available");
        assert_eq!(update.latest_version.as_deref(), Some("0.2.0"));
        assert_eq!(
            update.release_url.as_deref(),
            Some("https://github.com/pcsz3695/GPTBox/releases/tag/v0.2.0")
        );
        assert!(update.notes.as_deref().unwrap().contains("修复菜单"));
        assert!(verify_sha256_hex(b"abc", update.sha256.as_deref().unwrap()).unwrap());
        let same = interpret_release_metadata("0.2.0", SAMPLE);
        assert_eq!(same.status, "up_to_date");
        let ahead = interpret_release_metadata("0.3.0", SAMPLE);
        assert_eq!(ahead.status, "up_to_date");
    }

    #[test]
    fn bad_metadata_and_failed_fetches_stay_quiet() {
        assert_eq!(
            interpret_release_metadata("0.1.0", r#"{"tag_name":"latest"}"#).status,
            "invalid"
        );
        assert_eq!(
            interpret_release_metadata("0.1.0", "not-json").status,
            "invalid"
        );
        assert_eq!(
            interpret_release_metadata("beta", r#"{"version":"0.2.0"}"#).status,
            "invalid"
        );
        let insecure = interpret_release_metadata(
            "0.1.0",
            r#"{"version":"0.2.0","html_url":"http://example.com/gptbox","sha256":"zzzz"}"#,
        );
        assert_eq!(insecure.status, "invalid");
        assert!(insecure.release_url.is_none());
        let offline = update_result_from_fetch("0.1.0", Err("timeout".into()));
        assert_eq!(offline.status, "offline");
        assert!(offline.message.contains("继续使用"));
        assert!(!is_allowed_update_url("http://example.com/app"));
        assert!(!is_allowed_update_url("https://127.0.0.1/app"));
        assert!(!is_allowed_update_url("https://user:pass@example.com/app"));
        assert!(is_allowed_update_url(DEFAULT_RELEASE_FEED));
    }

    #[test]
    fn finder_command_and_external_url_whitelist_reject_google_oauth_and_gemini() {
        let (program, args) = file_manager_command(std::path::Path::new("/tmp/gptbox-data"));
        assert!(program.contains("open") || program == "explorer" || program == "xdg-open");
        assert_eq!(args, vec!["/tmp/gptbox-data".to_string()]);

        assert!(is_allowed_external_url(
            "https://github.com/pcsz3695/GPTBox/releases"
        ));
        assert!(is_allowed_external_url(
            "  https://GITHUB.COM/pcsz3695/GPTBox/releases/tag/v0.2.0  "
        ));

        for rejected in [
            "https://gemini.google.com/usage",
            "https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&response_type=code",
            "http://github.com/pcsz3695/GPTBox/releases",
            "https://github.com:443/pcsz3695/GPTBox/releases",
            "https://user:pass@github.com/pcsz3695/GPTBox/releases",
            "https://github.com.evil.com/pcsz3695/GPTBox/releases",
            "https://github.com/pcsz3695/GPTBox",
            "https://github.com/pcsz3695/GPTBox/releases?token=1",
            "https://github.com/pcsz3695/GPTBox/releases#frag",
            "https://github.com\\@evil.com/pcsz3695/GPTBox/releases",
            "https://example.com",
            "file:///etc/passwd",
        ] {
            assert!(!is_allowed_external_url(rejected), "{rejected}");
        }
    }
}


fn is_trusted_feed_url(raw: &str) -> bool {
    let Ok(url) = tauri::Url::parse(raw) else { return false; };
    url.scheme() == "https" && url.username().is_empty() && url.password().is_none()
        && matches!(url.host_str(), Some("api.github.com" | "github.com" | "objects.githubusercontent.com"))
}

#[cfg(test)]
mod feed_security_tests {
    use super::*;
    #[test]
    fn feed_requires_trusted_https_origin() {
        for url in ["https://api.github.com/repos/a/b", "https://github.com/a", "https://objects.githubusercontent.com/a"] {
            assert!(is_trusted_feed_url(url));
        }
        for url in ["http://github.com/a", "https://evil.example/a", "https://github.com.evil.example", "https://user@github.com/a"] {
            assert!(!is_trusted_feed_url(url));
        }
    }
}
