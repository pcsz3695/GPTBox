use crate::system::user_error;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

/// 宿主枚举（兼容 @omnibox/shared 的 HostId 反序列化，GPTBox 仅启用 Codex/ChatGPT 单宿主）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum HostKind {
    #[serde(rename = "codex")]
    Codex,
    #[serde(rename = "antigravity")]
    Antigravity,
    #[serde(rename = "gemini")]
    Gemini,
    #[serde(rename = "cursor-grok")]
    CursorGrok,
}

impl HostKind {
    pub fn display_name(&self) -> &'static str {
        match self {
            HostKind::Codex => "ChatGPT",
            HostKind::Antigravity => "Antigravity",
            HostKind::Gemini => "Gemini",
            HostKind::CursorGrok => "Cursor",
        }
    }

    pub fn supported() -> [HostKind; 1] {
        [HostKind::Codex]
    }

    pub fn all() -> [HostKind; 4] {
        [
            HostKind::Codex,
            HostKind::Antigravity,
            HostKind::Gemini,
            HostKind::CursorGrok,
        ]
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostPathDescriptor {
    pub host: HostKind,
    /// 宿主机原生数据目录（GPTBox 严格 100% 只读访问，绝不写入或加写锁）
    pub native_home: Option<String>,
    /// sha256(normcase(native_home))，用于防串号物理分桶
    pub native_home_hash: Option<String>,
    pub native_home_exists: bool,
    /// 候选官方应用可执行路径列表
    pub candidate_binaries: Vec<String>,
}

/// 获取跨平台用户主目录（macOS `$HOME` / Windows `%USERPROFILE%`）
pub fn user_home_dir() -> Option<PathBuf> {
    let order = if cfg!(windows) {
        ["USERPROFILE", "HOME"]
    } else {
        ["HOME", "USERPROFILE"]
    };
    order.into_iter().find_map(|key| {
        env::var_os(key)
            .filter(|value| !value.to_string_lossy().trim().is_empty())
            .map(PathBuf::from)
    })
}

#[cfg(target_os = "macos")]
fn case_insensitive_ancestor(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    for ancestor in path.ancestors() {
        let Some(name) = ancestor.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some((index, letter)) = name.char_indices().find(|(_, ch)| ch.is_ascii_alphabetic())
        else {
            continue;
        };
        let mut alternate = name.to_owned();
        let flipped = if letter.is_ascii_lowercase() {
            letter.to_ascii_uppercase()
        } else {
            letter.to_ascii_lowercase()
        };
        alternate.replace_range(index..index + 1, &flipped.to_string());
        return matches!((fs::metadata(ancestor), fs::metadata(ancestor.with_file_name(alternate))),
            (Ok(a), Ok(b)) if a.dev() == b.dev() && a.ino() == b.ino());
    }
    false
}

fn allowed_system_symlink(path: &Path, target: &Path) -> bool {
    cfg!(target_os = "macos")
        && matches!(
            (path.to_str(), target.to_str()),
            (Some("/tmp"), Some("/private/tmp")) | (Some("/var"), Some("/private/var"))
        )
}

#[cfg(unix)]
fn secure_owned_directory(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    extern "C" {
        fn geteuid() -> u32;
    }
    let meta = fs::symlink_metadata(path)
        .map_err(|e| user_error("暂时无法读取数据文件夹，请检查保存位置是否可访问", e))?;
    if !meta.is_dir() || meta.uid() != unsafe { geteuid() } {
        return Err("这个数据文件夹不属于当前账户，请为 GPTBox 使用本人拥有的独立文件夹".into());
    }
    if meta.permissions().mode() & 0o7777 != 0o700 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|e| user_error("无法保护数据文件夹，请检查当前账户是否有权使用该文件夹", e))?;
    }
    Ok(())
}

/// 解析各宿主的本地只读数据目录（严禁向这些目录执行任何写操作）
pub fn resolve_host_native_home(host: HostKind) -> Option<PathBuf> {
    let home = user_home_dir()?;
    match host {
        HostKind::Codex => {
            if let Ok(codex_home) = env::var("CODEX_HOME") {
                if !codex_home.trim().is_empty() {
                    return Some(PathBuf::from(codex_home));
                }
            }
            Some(home.join(".codex"))
        }
        HostKind::Antigravity => Some(home.join(".gemini").join("antigravity")),
        HostKind::Gemini => Some(home.join(".gemini")),
        HostKind::CursorGrok => {
            #[cfg(windows)]
            let support = env::var_os("APPDATA")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("AppData/Roaming"));
            #[cfg(target_os = "macos")]
            let support = home.join("Library/Application Support");
            #[cfg(not(any(windows, target_os = "macos")))]
            let support = home.join(".config");
            Some(support.join("Cursor"))
        }
    }
}

/// 解析各宿主在 macOS 与 Windows 下的官方安装可执行路径候选集
pub fn candidate_host_binaries(host: HostKind) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let home = user_home_dir();

    #[cfg(target_os = "macos")]
    {
        let app_bundles: &[(&str, &str)] = match host {
            HostKind::Codex => &[
                ("ChatGPT.app", "Contents/MacOS/ChatGPT"),
                ("Codex.app", "Contents/MacOS/Codex"),
            ],
            HostKind::Antigravity => &[("Antigravity.app", "Contents/MacOS/Antigravity")],
            HostKind::Gemini => &[("Gemini.app", "Contents/MacOS/Gemini")],
            HostKind::CursorGrok => &[("Cursor.app", "Contents/MacOS/Cursor")],
        };

        for (bundle, inner_bin) in app_bundles {
            candidates.push(PathBuf::from("/Applications").join(bundle).join(inner_bin));
            if let Some(ref h) = home {
                candidates.push(h.join("Applications").join(bundle).join(inner_bin));
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let local_app_data = env::var("LOCALAPPDATA")
            .ok()
            .map(PathBuf::from)
            .or_else(|| home.as_ref().map(|h| h.join("AppData").join("Local")));
        let program_files = env::var("ProgramFiles")
            .ok()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"));

        match host {
            HostKind::Codex => {
                if let Some(ref lad) = local_app_data {
                    candidates.push(lad.join("Programs").join("ChatGPT").join("ChatGPT.exe"));
                }
                candidates.push(program_files.join("ChatGPT").join("ChatGPT.exe"));
                if let Some(ref lad) = local_app_data {
                    candidates.push(lad.join("Programs").join("Codex").join("Codex.exe"));
                }
                candidates.push(program_files.join("Codex").join("Codex.exe"));
            }
            HostKind::Antigravity => {
                if let Some(ref lad) = local_app_data {
                    candidates.push(
                        lad.join("Programs")
                            .join("Antigravity")
                            .join("Antigravity.exe"),
                    );
                }
                candidates.push(program_files.join("Antigravity").join("Antigravity.exe"));
            }
            HostKind::Gemini => {
                // 架构蓝图共识 #03：原生 Gemini.app 仅限 macOS，Windows 走 Web/复用旁路
            }
            HostKind::CursorGrok => {
                if let Some(ref lad) = local_app_data {
                    candidates.push(lad.join("Programs").join("cursor").join("Cursor.exe"));
                }
                candidates.push(program_files.join("Cursor").join("Cursor.exe"));
            }
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (&host, &home);
    }

    candidates
}

/// 跨平台路径规范化并计算 `sha256(normcase(native_home))`（防串号分区键）
pub fn compute_native_home_hash(path: &Path) -> String {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        env::current_dir().unwrap_or_default().join(path)
    };
    let mut parts = Vec::new();
    let mut ancestor = absolute.as_path();
    let canonical = loop {
        if let Ok(value) = ancestor.canonicalize() {
            break value;
        }
        match (ancestor.file_name(), ancestor.parent()) {
            (Some(name), Some(parent)) => {
                parts.push(name);
                ancestor = parent;
            }
            _ => break ancestor.to_owned(),
        }
    };
    let mut full = canonical.clone();
    for part in parts.into_iter().rev() {
        full.push(part);
    }
    let normalized = full.to_string_lossy().into_owned();
    #[cfg(windows)]
    let normalized = {
        let path = normalized
            .strip_prefix(r"\\?\UNC\")
            .map(|s| format!(r"\\{s}"))
            .unwrap_or_else(|| normalized.trim_start_matches(r"\\?\").to_string());
        path.replace('\\', "/").to_lowercase()
    };
    #[cfg(target_os = "macos")]
    let normalized = if case_insensitive_ancestor(&canonical) {
        normalized.to_ascii_lowercase()
    } else {
        normalized
    };
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    hex::encode(hasher.finalize())
}

/// 获取并初始化 GPTBox 自有私有数据目录（继续读取 dev.omnibox.desktop 保证历史账本零丢失，严格 0700 权限、防符号链接）
pub fn ensure_omnibox_private_data_dir() -> Result<PathBuf, String> {
    let base = if let Ok(override_dir) = env::var("OMNIBOX_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            PathBuf::from(override_dir)
        } else {
            default_omnibox_data_dir()?
        }
    } else {
        default_omnibox_data_dir()?
    };

    if base
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("GPTBox 的数据保存位置不完整，请使用不含“..”的完整文件夹路径".into());
    }
    let mut protected: Vec<PathBuf> = HostKind::all()
        .into_iter()
        .filter_map(resolve_host_native_home)
        .collect();
    if let Some(home) = user_home_dir() {
        protected.push(home.join(".codex"));
    }
    if let Some(cursor) = resolve_host_native_home(HostKind::CursorGrok) {
        if let Some(support) = cursor.parent() {
            for name in [
                "Antigravity",
                "Codex",
                "ChatGPT",
                "com.openai.codex",
                "com.openai.chat",
                "Grok Bot",
            ] {
                protected.push(support.join(name));
            }
        }
    }
    let protected: Vec<_> = protected
        .iter()
        .map(|path| compute_native_home_hash(path))
        .collect();
    let base = if base.is_absolute() {
        base
    } else {
        env::current_dir()
            .map_err(|e| user_error("暂时无法确定数据保存位置，请检查启动配置后再试", e))?
            .join(base)
    };
    for parent in base.ancestors() {
        if protected.contains(&compute_native_home_hash(parent))
            || (cfg!(target_os = "macos")
                && parent
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("app")))
        {
            return Err("这个保存位置属于其他应用，请为 GPTBox 使用独立的数据文件夹".into());
        }
        if fs::symlink_metadata(parent).is_ok_and(|m| m.file_type().is_symlink())
            && (parent == base
                || !parent
                    .canonicalize()
                    .is_ok_and(|target| allowed_system_symlink(parent, &target)))
        {
            return Err(
                "这个保存位置通过链接指向了其他文件夹，请为 GPTBox 使用直接的文件夹路径".into(),
            );
        }
    }
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&base).map_err(|e| {
        user_error(
            "无法创建 GPTBox 的数据文件夹，请检查保存位置是否可写及磁盘空间是否充足",
            e,
        )
    })?;
    #[cfg(unix)]
    secure_owned_directory(&base)?;

    Ok(base)
}

fn default_omnibox_data_dir() -> Result<PathBuf, String> {
    let home = user_home_dir().ok_or_else(|| {
        "找不到当前账户的个人文件夹，请使用自己的系统账户重新打开 GPTBox".to_string()
    })?;
    #[cfg(target_os = "macos")]
    {
        Ok(home
            .join("Library")
            .join("Application Support")
            .join("dev.omnibox.desktop"))
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(local_app_data) = env::var("LOCALAPPDATA") {
            if !local_app_data.trim().is_empty() {
                return Ok(PathBuf::from(local_app_data).join("OmniBox"));
            }
        }
        Ok(home.join("AppData").join("Local").join("OmniBox"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(home.join(".local").join("share").join("omnibox"))
    }
}

/// 原子写入 GPTBox 自有私有文件（拒绝符号链接、0600 权限、同卷临时文件 fsync + rename）
pub fn atomic_write_private_file(target: &Path, content: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "数据保存位置不完整，请检查 GPTBox 的启动配置后再试".to_string())?;
    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| {
            user_error(
                "无法创建数据文件夹，请检查保存位置是否可写及磁盘空间是否充足",
                e,
            )
        })?;
    }

    if let Ok(meta) = fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err(
                "数据文件通过链接指向了其他位置，本次保存已暂停。请为 GPTBox 使用独立的数据文件夹"
                    .to_string(),
            );
        }
    }

    let mut nonce = [0u8; 6];
    getrandom::getrandom(&mut nonce)
        .map_err(|e| user_error("暂时无法安全保存数据，请稍候再试", e))?;
    let tmp_name = format!(
        ".{}.tmp-{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("omnibox"),
        hex::encode(nonce)
    );
    let tmp_path = parent.join(tmp_name);

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(&tmp_path).map_err(|e| {
        user_error(
            "暂时无法保存数据，请检查保存位置是否可写及磁盘空间是否充足",
            e,
        )
    })?;
    file.write_all(content)
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            user_error("数据尚未保存成功，请检查磁盘空间后再试", e)
        })?;
    drop(file);

    fs::rename(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        user_error("数据文件暂时无法更新，请检查保存位置是否可写后再试", e)
    })
}

#[tauri::command]
pub fn get_platform_host_paths() -> Result<Vec<HostPathDescriptor>, String> {
    let mut out = Vec::with_capacity(1);
    for host in HostKind::supported() {
        let native = resolve_host_native_home(host);
        let exists = native.as_ref().map(|p| p.exists()).unwrap_or(false);
        let hash = native.as_ref().map(|p| compute_native_home_hash(p));
        let candidates = candidate_host_binaries(host)
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();

        out.push(HostPathDescriptor {
            host,
            native_home: native.map(|p| p.to_string_lossy().into_owned()),
            native_home_hash: hash,
            native_home_exists: exists,
            candidate_binaries: candidates,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn owned_directory_permissions_are_healed_but_symlinks_are_rejected() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = env::temp_dir().join(format!(
            "omnibox-private-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        secure_owned_directory(&dir).unwrap();
        assert_eq!(
            fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700
        );
        let linked = dir.join("link");
        symlink(&dir, &linked).unwrap();
        assert!(secure_owned_directory(&linked).is_err());
        fs::remove_file(linked).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn case_probe_walks_past_non_ascii_and_numeric_names() {
        let root = env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("omnibox-case-{}", std::process::id()));
        let path = root.join("中文").join("12345");
        fs::create_dir_all(&path).unwrap();
        assert_eq!(
            case_insensitive_ancestor(&path),
            case_insensitive_ancestor(&root)
        );
        if case_insensitive_ancestor(&root) {
            assert_eq!(
                compute_native_home_hash(&path.join(".codex")),
                compute_native_home_hash(&path.join(".CODEX"))
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_known_system_root_links_are_allowed() {
        assert_eq!(
            allowed_system_symlink(Path::new("/tmp"), Path::new("/private/tmp")),
            cfg!(target_os = "macos")
        );
        assert_eq!(
            allowed_system_symlink(Path::new("/var"), Path::new("/private/var")),
            cfg!(target_os = "macos")
        );
        assert!(!allowed_system_symlink(
            Path::new("/Users/person/link"),
            Path::new("/private/tmp")
        ));
        assert!(!allowed_system_symlink(
            Path::new("/tmp"),
            Path::new("/Users/person")
        ));
    }

    #[test]
    fn default_data_dir_preserves_existing_ledger_and_exposes_only_codex_host() {
        assert_eq!(HostKind::supported(), [HostKind::Codex]);
        assert_eq!(HostKind::Codex.display_name(), "ChatGPT");
        let paths = get_platform_host_paths().unwrap();
        assert_eq!(paths.len(), 1);
        assert_eq!(paths[0].host, HostKind::Codex);
        #[cfg(target_os = "macos")]
        {
            let data = default_omnibox_data_dir().unwrap();
            assert!(
                data.ends_with("Library/Application Support/dev.omnibox.desktop"),
                "must preserve dev.omnibox.desktop ledger dir: {}",
                data.display()
            );
            assert!(paths[0]
                .candidate_binaries
                .iter()
                .any(|p| p.ends_with("/ChatGPT.app/Contents/MacOS/ChatGPT")));
            assert!(paths[0]
                .candidate_binaries
                .iter()
                .any(|p| p.ends_with("/Codex.app/Contents/MacOS/Codex")));
        }
    }
}
