use crate::sidecar::SidecarManager;
use crate::system::user_error;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::image::Image;
#[cfg(target_os = "macos")]
use tauri::menu::Submenu;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WebviewUrl, WindowEvent,
};

static EXITING: AtomicBool = AtomicBool::new(false);

pub fn mark_exiting() {
    EXITING.store(true, Ordering::SeqCst);
}

pub fn request_app_exit(app: &AppHandle) {
    mark_exiting();
    if let Some(sidecar) = app.try_state::<SidecarManager>() {
        sidecar.shutdown();
    }
    app.exit(0);
}

/// 系统托盘 / macOS 菜单栏浮窗固定规格 372 × 500（1:1 对齐 GravityBox MenuPanelController）
pub const TRAY_POPOVER_WIDTH: f64 = 372.0;
pub const TRAY_POPOVER_HEIGHT: f64 = 500.0;
pub const TRAY_POPOVER_CORNER_RADIUS: f64 = 16.0;
pub const TRAY_WINDOW_LABEL: &str = "tray-popover";
pub const WORKBENCH_WINDOW_LABEL: &str = "workbench";
const WORKBENCH_WIDTH: f64 = 1000.0;
const WORKBENCH_HEIGHT: f64 = 690.0;
const WORKBENCH_MIN_WIDTH: f64 = 860.0;
const WORKBENCH_MIN_HEIGHT: f64 = 560.0;

#[cfg(any(target_os = "macos", test))]
fn workbench_vibrancy_effects() -> tauri::utils::config::WindowEffectsConfig {
    tauri::window::EffectsBuilder::new()
        .effect(tauri::window::Effect::UnderWindowBackground)
        .build()
}

#[cfg(any(target_os = "macos", test))]
fn tray_popover_vibrancy_effects() -> tauri::utils::config::WindowEffectsConfig {
    tauri::window::EffectsBuilder::new()
        .effect(tauri::window::Effect::Popover)
        .radius(TRAY_POPOVER_CORNER_RADIUS)
        .build()
}

pub fn apply_workbench_vibrancy(win: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let _ = win.set_effects(workbench_vibrancy_effects());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win;
    }
}

pub fn apply_tray_popover_vibrancy(popover: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let _ = popover.set_effects(tray_popover_vibrancy_effects());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = popover;
    }
}

/// 在 macOS 上为主工作台与菜单栏浮窗应用原生毛玻璃材质，非 macOS 或无头环境静默忽略。
pub fn apply_native_window_chrome(app: &AppHandle) {
    if let Some(workbench) = app.get_webview_window(WORKBENCH_WINDOW_LABEL) {
        apply_workbench_vibrancy(&workbench);
    }
    if let Some(popover) = app.get_webview_window(TRAY_WINDOW_LABEL) {
        apply_tray_popover_vibrancy(&popover);
    }
}

const ALLOWED_NAVIGATION_ORIGINS: &[&str] = &[
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
    #[cfg(debug_assertions)]
    "http://127.0.0.1:5173",
    #[cfg(debug_assertions)]
    "http://localhost:5173",
];

fn allowed_navigation_origin(url: &tauri::Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    if host.is_empty() {
        return false;
    }
    let origin = match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    };
    ALLOWED_NAVIGATION_ORIGINS.contains(&origin.as_str())
}

/// 即使旧版前端在打开主窗失败后改写 URL，也不能改变另一窗口的用途。
/// 只放行打包页和本机开发页，并且 surface 必须对应该窗口。
pub fn window_accepts_url(label: &str, url: &tauri::Url) -> bool {
    if !allowed_navigation_origin(url) {
        return false;
    }
    let surface = url
        .query_pairs()
        .find(|(key, _)| key == "surface")
        .map(|(_, value)| value);
    match label {
        // 托盘浮窗的页面标记是 tray；标签本身也允许同名 surface。
        TRAY_WINDOW_LABEL => matches!(surface.as_deref(), Some("tray") | Some("tray-popover")),
        WORKBENCH_WINDOW_LABEL => matches!(surface.as_deref(), None | Some("workbench")),
        // 配置里的主窗口标签是 workbench。审计口径中的 main 只接受同名 surface。
        "main" => surface.as_deref() == Some("main"),
        _ => false,
    }
}

/// GPTBox 主界面精简为 4 页：总览(overview)、用量(ledger)、设置(more)、关于(about)。
fn workbench_view(view: Option<&str>) -> Option<&str> {
    view.filter(|view| matches!(*view, "overview" | "ledger" | "more" | "about"))
}

fn require_workbench_view(view: Option<&str>) -> Result<Option<&str>, String> {
    match view {
        None => Ok(None),
        Some(_) => workbench_view(view)
            .map(Some)
            .ok_or_else(|| "无法打开该页面，请从 GPTBox 重新选择。".to_string()),
    }
}

fn menu_action(action: Option<&str>) -> Option<&str> {
    action.filter(|action| matches!(*action, "open-about" | "open-settings" | "check-updates"))
}

fn workbench_url(view: Option<&str>) -> String {
    match workbench_view(view) {
        Some(view) => format!("/?surface=workbench&view={view}"),
        None => "/?surface=workbench".into(),
    }
}

fn workbench_target_url(view: Option<&str>, action: Option<&str>) -> String {
    let base = workbench_url(view);
    match (workbench_view(view), menu_action(action)) {
        (Some(_), Some(action)) => format!("{base}&action={action}"),
        _ => base,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MenuCommand {
    OpenWorkbench,
    NavOverview,
    NavLedger,
    OpenSettings,
    OpenAbout,
    OpenChatgpt,
    CheckUpdates,
    RefreshQuotas,
    Quit,
}

fn resolve_menu_command(id: &str) -> Option<MenuCommand> {
    match id {
        "open_workbench" | "tray_open_workbench" | "bring_workbench_front" => {
            Some(MenuCommand::OpenWorkbench)
        }
        "nav_overview" | "tray_nav_overview" => Some(MenuCommand::NavOverview),
        "nav_ledger" | "tray_nav_ledger" => Some(MenuCommand::NavLedger),
        "open_settings" | "tray_open_settings" => Some(MenuCommand::OpenSettings),
        "open_about" | "tray_open_about" => Some(MenuCommand::OpenAbout),
        "open_chatgpt" | "tray_open_chatgpt" => Some(MenuCommand::OpenChatgpt),
        "check_updates" | "tray_check_updates" => Some(MenuCommand::CheckUpdates),
        "refresh_quotas_now" => Some(MenuCommand::RefreshQuotas),
        "quit_gptbox" | "tray_quit_gptbox" | "quit_omnibox" => Some(MenuCommand::Quit),
        _ => None,
    }
}

pub(crate) fn show_window_error(app: &AppHandle, message: &str) {
    eprintln!("GPTBox: {message}");
    let tray = app.get_webview_window(TRAY_WINDOW_LABEL);
    let workbench = app.get_webview_window(WORKBENCH_WINDOW_LABEL);
    let Some(window) = tray
        .clone()
        .filter(|window| window.is_visible().unwrap_or(false))
        .or_else(|| {
            workbench
                .clone()
                .filter(|window| window.is_visible().unwrap_or(false))
        })
        .or(tray)
        .or(workbench)
    else {
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        if window.show().is_ok() && window.label() == TRAY_WINDOW_LABEL {
            let _ = app.emit_to(TRAY_WINDOW_LABEL, "omnibox://tray-visibility", true);
        }
        let _ = window.set_focus();
    }
    // 菜单事件没有返回错误的调用方，在原窗口显示可关闭的提示。
    // 用 JSON 编码和 textContent 保证错误内容只作为文字显示。
    let text = serde_json::to_string(message).expect("serialize message");
    let script = format!(
        r#"(() => {{
        document.getElementById('omnibox-native-error')?.remove();
        const panel = document.createElement('div');
        panel.id = 'omnibox-native-error';
        panel.setAttribute('role', 'alert');
        panel.style.cssText = 'position:fixed;z-index:2147483647;left:12px;right:12px;bottom:12px;padding:16px;border:1px solid #b45309;border-radius:12px;background:#fffbeb;color:#422006;font:14px/1.6 system-ui;box-shadow:0 6px 24px #0003';
        const text = document.createElement('p');
        text.style.margin = '0 0 10px';
        text.textContent = {text};
        const close = document.createElement('button');
        close.type = 'button';
        close.textContent = '知道了';
        close.style.cssText = 'padding:6px 12px;border:1px solid #92400e;border-radius:6px;background:white;color:#422006;cursor:pointer;font:inherit';
        close.onclick = () => panel.remove();
        panel.append(text, close);
        document.body.append(panel);
    }})()"#
    );
    if let Err(err) = window.eval(script) {
        eprintln!("GPTBox: 无法显示窗口提示 ({err})");
    }
}

/// 托盘分页对齐 GravityBox 简洁结构（用量 / 配额）并兼容单宿主标签。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TrayTab {
    Usage,
    Quota,
    Overview,
    Codex,
}

impl TrayTab {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrayTab::Usage => "usage",
            TrayTab::Quota => "quota",
            TrayTab::Overview => "overview",
            TrayTab::Codex => "codex",
        }
    }

    pub fn from_opt_str(raw: Option<&str>) -> Self {
        match raw.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
            Some("usage") => TrayTab::Usage,
            Some("quota") | Some("quotas") => TrayTab::Quota,
            Some("overview") | Some("all") => TrayTab::Overview,
            Some("codex") | Some("chatgpt") => TrayTab::Codex,
            _ => TrayTab::Usage,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TrayTabSwitchPayload {
    tab: &'static str,
}

const ATTENTION_RGB: [u8; 3] = [255, 69, 28];
const TRAY_TEMPLATE_ALPHA: &[u8; 64 * 64] = include_bytes!("../icons/tray-template-64.alpha");

/// macOS 使用模板 alpha（GPT 六瓣花结 + 中心 3D 盒芯单色剪影）；其他平台用浅色主体和深色描边，兼容深浅任务栏。
fn build_gptbox_tray_rgba_icon(template: bool) -> Image<'static> {
    compose_tray_icon(template, false)
}

fn compose_tray_icon(template: bool, attention: bool) -> Image<'static> {
    const SIZE: usize = 64;
    let mut rgba = vec![0u8; SIZE * SIZE * 4];

    for y in 0..SIZE {
        for x in 0..SIZE {
            let alpha = TRAY_TEMPLATE_ALPHA[y * SIZE + x];
            if alpha == 0 {
                continue;
            }
            let idx = (y * SIZE + x) * 4;
            let color = if template {
                0
            } else {
                let interior = alpha >= 220
                    && x > 0
                    && y > 0
                    && x + 1 < SIZE
                    && y + 1 < SIZE
                    && TRAY_TEMPLATE_ALPHA[y * SIZE + (x - 1)] >= 160
                    && TRAY_TEMPLATE_ALPHA[y * SIZE + (x + 1)] >= 160
                    && TRAY_TEMPLATE_ALPHA[(y - 1) * SIZE + x] >= 160
                    && TRAY_TEMPLATE_ALPHA[(y + 1) * SIZE + x] >= 160;
                if interior {
                    245
                } else {
                    35
                }
            };
            rgba[idx] = color;
            rgba[idx + 1] = color;
            rgba[idx + 2] = color;
            rgba[idx + 3] = alpha;
        }
    }

    if attention {
        paint_attention_dot(&mut rgba, SIZE);
    }
    Image::new_owned(rgba, SIZE as u32, SIZE as u32)
}

/// 在图标右上角叠一层抗锯齿橙红点。背景透明处保留点的颜色，边缘用覆盖率做透明度。
fn paint_attention_dot(rgba: &mut [u8], size: usize) {
    const CX: f32 = 50.0;
    const CY: f32 = 13.0;
    const RADIUS: f32 = 6.2;
    for y in 0..size {
        for x in 0..size {
            let px = x as f32 + 0.5;
            let py = y as f32 + 0.5;
            let distance = ((px - CX).powi(2) + (py - CY).powi(2)).sqrt();
            let coverage = (RADIUS - distance + 0.5).clamp(0.0, 1.0);
            if coverage <= 0.0 {
                continue;
            }
            let idx = (y * size + x) * 4;
            let dst_a = rgba[idx + 3] as f32 / 255.0;
            let out_a = coverage + dst_a * (1.0 - coverage);
            if out_a <= 0.0 {
                continue;
            }
            for channel in 0..3 {
                let src = ATTENTION_RGB[channel] as f32;
                let dst = rgba[idx + channel] as f32;
                rgba[idx + channel] =
                    ((src * coverage + dst * dst_a * (1.0 - coverage)) / out_a).round() as u8;
            }
            rgba[idx + 3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
        }
    }
}

fn popover_position(
    anchor: PhysicalPosition<f64>,
    work_origin: PhysicalPosition<i32>,
    work_size: tauri::PhysicalSize<u32>,
    scale: f64,
) -> PhysicalPosition<i32> {
    let width = (TRAY_POPOVER_WIDTH * scale).round() as i32;
    let height = (TRAY_POPOVER_HEIGHT * scale).round() as i32;
    let margin = (8.0 * scale).round() as i32;
    let min_x = work_origin.x + margin;
    let max_x = (work_origin.x + work_size.width as i32 - width - margin).max(min_x);
    let min_y = work_origin.y + margin;
    let max_y = (work_origin.y + work_size.height as i32 - height - margin).max(min_y);
    let x = (anchor.x.round() as i32 - width / 2).clamp(min_x, max_x);
    let y = if anchor.y <= f64::from(work_origin.y) + f64::from(work_size.height) / 2.0 {
        anchor.y.round() as i32 + margin
    } else {
        anchor.y.round() as i32 - height - margin
    };
    PhysicalPosition::new(x, y.clamp(min_y, max_y))
}

/// 计算跨平台浮窗锚定坐标（macOS 顶部菜单栏向下展开，Windows 底部/顶部任务栏自适应裁剪）
fn position_popover_near_click(app: &AppHandle, click_pos: Option<PhysicalPosition<f64>>) {
    let Some(win) = app.get_webview_window(TRAY_WINDOW_LABEL) else {
        return;
    };

    let Some(anchor) = click_pos else {
        let _ = win.center();
        return;
    };

    let monitor = app
        .monitor_from_point(anchor.x, anchor.y)
        .ok()
        .flatten()
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| win.primary_monitor().ok().flatten());

    if let Some(mon) = monitor {
        let work = mon.work_area();
        let _ = win.set_position(popover_position(
            anchor,
            work.position,
            work.size,
            mon.scale_factor(),
        ));
    }
}

pub fn show_tray_popover_at_tab(
    app: &AppHandle,
    tab: TrayTab,
    click_pos: Option<PhysicalPosition<f64>>,
) -> Result<(), String> {
    let win = app
        .get_webview_window(TRAY_WINDOW_LABEL)
        .ok_or_else(|| "快速查看窗口暂时不可用，请重新打开 GPTBox 后再试".to_string())?;

    if click_pos.is_some() {
        position_popover_near_click(app, click_pos);
    }
    // 移动到目标显示器后再按其 DPI 锁定逻辑尺寸。
    lock_tray_popover_size(app);

    win.show()
        .map_err(|e| user_error("暂时无法展开快速查看窗口，请再点一次托盘图标", e))?;
    let _ = win.set_focus();
    let _ = app.emit_to(TRAY_WINDOW_LABEL, "omnibox://tray-visibility", true);
    let _ = app.emit_to(
        TRAY_WINDOW_LABEL,
        "omnibox://tray-tab",
        TrayTabSwitchPayload { tab: tab.as_str() },
    );
    Ok(())
}

static LAST_BLUR: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
static TRAY_PRESS_DISMISSES: AtomicBool = AtomicBool::new(false);

fn hide_tray_popover(window: &tauri::WebviewWindow) {
    if window.hide().is_ok() {
        let _ = window.emit_to(TRAY_WINDOW_LABEL, "omnibox://tray-visibility", false);
    }
}

pub fn toggle_tray_popover(app: &AppHandle, click_pos: PhysicalPosition<f64>) {
    let Some(win) = app.get_webview_window(TRAY_WINDOW_LABEL) else {
        return;
    };

    if win.is_visible().unwrap_or(false) {
        hide_tray_popover(&win);
        return;
    }

    if LAST_BLUR
        .lock()
        .ok()
        .and_then(|v| *v)
        .is_some_and(|time| time.elapsed().as_millis() < 250)
    {
        return;
    }
    position_popover_near_click(app, Some(click_pos));
    lock_tray_popover_size(app);
    if win.show().is_ok() {
        let _ = win.set_focus();
        let _ = app.emit_to(TRAY_WINDOW_LABEL, "omnibox://tray-visibility", true);
    }
}

fn bind_workbench_close_to_hide(workbench: &tauri::WebviewWindow) {
    let wb_clone = workbench.clone();
    workbench.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            if EXITING.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            if wb_clone.hide().is_ok() {
                crate::autostart::sync_activation_policy(wb_clone.app_handle(), false);
            }
        }
    });
}

/// 主工作台关闭按钮改为隐藏至托盘常驻（保留 LSUIElement / Accessory 隐藏程序坞策略）
pub fn bind_workbench_lifetime(app: &AppHandle) {
    if let Some(workbench) = app.get_webview_window(WORKBENCH_WINDOW_LABEL) {
        let _ = workbench.set_title("GPTBox");
        apply_workbench_vibrancy(&workbench);
        bind_workbench_close_to_hide(&workbench);
    }
}

fn lock_tray_popover_size(app: &AppHandle) {
    if let Some(tray) = app.get_webview_window(TRAY_WINDOW_LABEL) {
        let size = LogicalSize::new(TRAY_POPOVER_WIDTH, TRAY_POPOVER_HEIGHT);
        let _ = tray.set_size(size);
        let _ = tray.set_min_size(Some(size));
        let _ = tray.set_max_size(Some(size));
    }
}

fn ensure_workbench_window(
    app: &AppHandle,
    view: Option<&str>,
    action: Option<&str>,
) -> Result<(tauri::WebviewWindow, bool), String> {
    if let Some(win) = app.get_webview_window(WORKBENCH_WINDOW_LABEL) {
        return Ok((win, false));
    }
    let builder = tauri::WebviewWindowBuilder::new(
        app,
        WORKBENCH_WINDOW_LABEL,
        WebviewUrl::App(workbench_target_url(view, action).into()),
    )
    .title("GPTBox")
    .inner_size(WORKBENCH_WIDTH, WORKBENCH_HEIGHT)
    .min_inner_size(WORKBENCH_MIN_WIDTH, WORKBENCH_MIN_HEIGHT)
    .resizable(true)
    .visible(true)
    .center();
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    let win = builder.build().map_err(|e| {
        user_error(
            "工作台暂时无法打开，请稍候再试；若仍无响应，请重新打开 GPTBox",
            e,
        )
    })?;
    apply_workbench_vibrancy(&win);
    bind_workbench_close_to_hide(&win);
    Ok((win, true))
}

pub(crate) fn focus_workbench(app: &AppHandle, view: Option<&str>) -> Result<(), String> {
    focus_workbench_action(app, view, None)
}

fn focus_workbench_action(
    app: &AppHandle,
    view: Option<&str>,
    action: Option<&str>,
) -> Result<(), String> {
    let view = require_workbench_view(view)?;
    crate::autostart::sync_activation_policy(app, true);
    static OPENING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _opening = OPENING
        .lock()
        .map_err(|e| user_error("工作台暂时无法打开，请重新打开 GPTBox 后再试", e))?;
    let (win, created) = ensure_workbench_window(app, view, action)?;
    win.set_min_size(Some(LogicalSize::new(
        WORKBENCH_MIN_WIDTH,
        WORKBENCH_MIN_HEIGHT,
    )))
    .map_err(|e| user_error("暂时无法恢复工作台大小，请重新打开 GPTBox 后再试", e))?;
    win.set_max_size(None::<LogicalSize<f64>>)
        .map_err(|e| user_error("暂时无法恢复工作台大小，请重新打开 GPTBox 后再试", e))?;
    win.show()
        .map_err(|e| user_error("工作台暂时无法显示，请稍候再试", e))?;
    win.unminimize()
        .map_err(|e| user_error("工作台暂时无法展开，请从任务栏或程序坞打开它", e))?;
    // 某些桌面禁止后台程序抢焦点；窗口已经显示，不能因此丢失导航。
    let _ = win.set_focus();
    // 新建窗口从 URL 读取目标页面，避免在前端还未监听事件时丢失导航。
    if let Some(view) = view.filter(|_| !created) {
        app.emit_to(WORKBENCH_WINDOW_LABEL, "omnibox://workbench-view", view)
            .map_err(|e| {
                user_error(
                    "工作台已打开，暂时无法切换页面，请在工作台中选择所需页面",
                    e,
                )
            })?;
    }
    if let Some(action) = menu_action(action) {
        if let Err(err) = app.emit_to(WORKBENCH_WINDOW_LABEL, action, ()) {
            eprintln!("GPTBox: 菜单动作暂未送到工作台 ({err})");
        }
    }
    Ok(())
}

fn open_menu_view(app: &AppHandle, view: &'static str) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(err) = focus_workbench(&app, Some(view)) {
            show_window_error(&app, &err);
        }
    });
}

fn open_menu_destination(app: &AppHandle, view: &str, action: &str) {
    let app = app.clone();
    let view = view.to_string();
    let action = action.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(err) = focus_workbench_action(&app, Some(&view), Some(&action)) {
            show_window_error(&app, &err);
        }
    });
}

fn execute_menu_command(app_handle: &AppHandle, command: MenuCommand) {
    match command {
        MenuCommand::OpenWorkbench => {
            let app = app_handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = focus_workbench(&app, None) {
                    show_window_error(&app, &err);
                }
            });
        }
        MenuCommand::NavOverview => open_menu_view(app_handle, "overview"),
        MenuCommand::NavLedger => open_menu_view(app_handle, "ledger"),
        MenuCommand::OpenSettings => open_menu_destination(app_handle, "more", "open-settings"),
        MenuCommand::OpenAbout => open_menu_destination(app_handle, "about", "open-about"),
        MenuCommand::OpenChatgpt => {
            let app = app_handle.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(err) = crate::process_guard::open_chatgpt_desktop() {
                    show_window_error(&app, &err);
                }
            });
        }
        MenuCommand::CheckUpdates => open_menu_destination(app_handle, "about", "check-updates"),
        MenuCommand::RefreshQuotas => {
            if let Err(err) =
                app_handle.emit_to(WORKBENCH_WINDOW_LABEL, "omnibox://refresh-quotas", ())
            {
                show_window_error(app_handle, &user_error("配额暂时无法刷新，请稍候再试", err));
            }
        }
        MenuCommand::Quit => request_app_exit(app_handle),
    }
}

/// 初始化跨平台系统托盘与原生菜单栏（对齐 GravityBox 4 页简洁结构）
pub fn setup_system_tray(app: &AppHandle) -> Result<(), String> {
    lock_tray_popover_size(app);
    // 失焦自动收起托盘浮窗
    if let Some(popover) = app.get_webview_window(TRAY_WINDOW_LABEL) {
        let _ = popover.set_title("GPTBox");
        apply_tray_popover_vibrancy(&popover);
        let popover_clone = popover.clone();
        popover.on_window_event(move |event| {
            if let WindowEvent::Focused(false) = event {
                if let Ok(mut last) = LAST_BLUR.lock() {
                    *last = Some(std::time::Instant::now());
                }
                hide_tray_popover(&popover_clone);
            }
        });
    }

    let tray_err = |e| user_error("托盘菜单暂时无法显示，请重新打开 GPTBox 后再试", e);
    let item_open_workbench =
        MenuItem::with_id(app, "tray_open_workbench", "打开 GPTBox", true, None::<&str>)
            .map_err(tray_err)?;
    let sep_top = PredefinedMenuItem::separator(app).map_err(tray_err)?;
    let item_overview = MenuItem::with_id(
        app,
        "tray_nav_overview",
        "总览",
        true,
        Some("CmdOrCtrl+1"),
    )
    .map_err(tray_err)?;
    let item_ledger =
        MenuItem::with_id(app, "tray_nav_ledger", "用量", true, Some("CmdOrCtrl+2"))
            .map_err(tray_err)?;
    let item_settings = MenuItem::with_id(
        app,
        "tray_open_settings",
        "设置…",
        true,
        Some("CmdOrCtrl+,"),
    )
    .map_err(tray_err)?;
    let item_about =
        MenuItem::with_id(app, "tray_open_about", "关于 GPTBox", true, None::<&str>)
            .map_err(tray_err)?;
    let sep_mid = PredefinedMenuItem::separator(app).map_err(tray_err)?;
    let item_open_chatgpt =
        MenuItem::with_id(app, "tray_open_chatgpt", "打开 ChatGPT", true, None::<&str>)
            .map_err(tray_err)?;
    let item_check_updates = MenuItem::with_id(
        app,
        "tray_check_updates",
        "检查更新…",
        true,
        None::<&str>,
    )
    .map_err(tray_err)?;
    let sep_bottom = PredefinedMenuItem::separator(app).map_err(tray_err)?;
    let item_quit =
        MenuItem::with_id(app, "tray_quit_gptbox", "退出 GPTBox", true, None::<&str>)
            .map_err(tray_err)?;

    let menu = Menu::with_items(
        app,
        &[
            &item_open_workbench,
            &sep_top,
            &item_overview,
            &item_ledger,
            &item_settings,
            &item_about,
            &sep_mid,
            &item_open_chatgpt,
            &item_check_updates,
            &sep_bottom,
            &item_quit,
        ],
    )
    .map_err(tray_err)?;

    let tray_builder = TrayIconBuilder::with_id("omnibox-tray");
    #[cfg(target_os = "macos")]
    let tray_builder = tray_builder.icon_templated(build_gptbox_tray_rgba_icon(true));
    #[cfg(not(target_os = "macos"))]
    let tray_builder = tray_builder.icon(build_gptbox_tray_rgba_icon(false));
    tray_builder
        .tooltip("GPTBox")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| {
            if let Some(command) = resolve_menu_command(event.id().as_ref()) {
                execute_menu_command(app_handle, command);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                position,
                button: MouseButton::Left,
                button_state,
                ..
            } = event
            {
                let app = tray.app_handle();
                if button_state == MouseButtonState::Down {
                    let visible = app
                        .get_webview_window(TRAY_WINDOW_LABEL)
                        .is_some_and(|window| window.is_visible().unwrap_or(false));
                    let just_blurred = LAST_BLUR
                        .lock()
                        .ok()
                        .and_then(|v| *v)
                        .is_some_and(|time| time.elapsed().as_millis() < 250);
                    TRAY_PRESS_DISMISSES.store(visible || just_blurred, Ordering::SeqCst);
                } else if TRAY_PRESS_DISMISSES.swap(false, Ordering::SeqCst) {
                    if let Some(window) = app.get_webview_window(TRAY_WINDOW_LABEL) {
                        hide_tray_popover(&window);
                    }
                } else {
                    toggle_tray_popover(app, position);
                }
            }
        })
        .build(app)
        .map_err(|e| user_error("托盘图标暂时无法显示，请重新打开 GPTBox 后再试", e))?;

    #[cfg(target_os = "macos")]
    {
        let menu_err = |e| user_error("菜单暂时无法显示，请重新打开 GPTBox 后再试", e);
        let about = MenuItem::with_id(app, "open_about", "关于 GPTBox", true, None::<&str>)
            .map_err(menu_err)?;
        let check_updates = MenuItem::with_id(app, "check_updates", "检查更新…", true, None::<&str>)
            .map_err(menu_err)?;
        let settings = MenuItem::with_id(app, "open_settings", "设置…", true, Some("CmdOrCtrl+,"))
            .map_err(menu_err)?;
        let open_chatgpt = MenuItem::with_id(app, "open_chatgpt", "打开 ChatGPT", true, None::<&str>)
            .map_err(menu_err)?;
        let hide = PredefinedMenuItem::hide(app, Some("隐藏 GPTBox")).map_err(menu_err)?;
        let hide_others =
            PredefinedMenuItem::hide_others(app, Some("隐藏其他")).map_err(menu_err)?;
        let show_all = PredefinedMenuItem::show_all(app, Some("显示全部")).map_err(menu_err)?;
        let app_sep_a = PredefinedMenuItem::separator(app).map_err(menu_err)?;
        let app_sep_b = PredefinedMenuItem::separator(app).map_err(menu_err)?;
        let app_sep_c = PredefinedMenuItem::separator(app).map_err(menu_err)?;
        let app_quit = MenuItem::with_id(
            app,
            "quit_gptbox",
            "退出 GPTBox",
            true,
            Some("CmdOrCtrl+Q"),
        )
        .map_err(menu_err)?;
        let app_menu = Submenu::with_items(
            app,
            "GPTBox",
            true,
            &[
                &about,
                &check_updates,
                &app_sep_a,
                &settings,
                &open_chatgpt,
                &app_sep_b,
                &hide,
                &hide_others,
                &show_all,
                &app_sep_c,
                &app_quit,
            ],
        )
        .map_err(menu_err)?;

        let edit_items = [
            PredefinedMenuItem::undo(app, Some("撤销")),
            PredefinedMenuItem::redo(app, Some("重做")),
            PredefinedMenuItem::separator(app),
            PredefinedMenuItem::cut(app, Some("剪切")),
            PredefinedMenuItem::copy(app, Some("复制")),
            PredefinedMenuItem::paste(app, Some("粘贴")),
            PredefinedMenuItem::select_all(app, Some("全选")),
        ]
        .into_iter()
        .collect::<tauri::Result<Vec<_>>>()
        .map_err(|e| user_error("编辑菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let edit_refs: Vec<&dyn tauri::menu::IsMenuItem<_>> = edit_items
            .iter()
            .map(|item| item as &dyn tauri::menu::IsMenuItem<_>)
            .collect();
        let edit_menu = Submenu::with_items(app, "编辑", true, &edit_refs)
            .map_err(|e| user_error("编辑菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;

        let nav_overview =
            MenuItem::with_id(app, "nav_overview", "总览", true, Some("CmdOrCtrl+1"))
                .map_err(|e| user_error("显示菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let nav_ledger =
            MenuItem::with_id(app, "nav_ledger", "用量", true, Some("CmdOrCtrl+2"))
                .map_err(|e| user_error("显示菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let view_menu = Submenu::with_items(app, "显示", true, &[&nav_overview, &nav_ledger])
            .map_err(|e| user_error("显示菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;

        let bring_front =
            MenuItem::with_id(app, "bring_workbench_front", "打开 GPTBox", true, None::<&str>)
                .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let window_sep = PredefinedMenuItem::separator(app)
            .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let minimize = PredefinedMenuItem::minimize(app, Some("最小化"))
            .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let zoom = PredefinedMenuItem::zoom(app, Some("缩放"))
            .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let close_window = PredefinedMenuItem::close_window(app, Some("关闭窗口"))
            .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;
        let window_menu = Submenu::with_items(
            app,
            "窗口",
            true,
            &[&bring_front, &window_sep, &minimize, &zoom, &close_window],
        )
        .map_err(|e| user_error("窗口菜单暂时无法显示，请重新打开 GPTBox 后再试", e))?;

        let native_menu = Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])
            .map_err(menu_err)?;
        app.set_menu(native_menu).map_err(menu_err)?;
        // TrayIconBuilder 的菜单监听器接收整个应用的菜单事件；只绑定一次退出。
    }

    Ok(())
}

fn apply_tray_icon(app: &AppHandle, alert: bool, tooltip: &str) -> Result<(), String> {
    let tray = app
        .tray_by_id("omnibox-tray")
        .ok_or_else(|| "托盘图标暂时不可用，请重新打开 GPTBox 后再试".to_string())?;
    if alert {
        tray.set_icon(Some(compose_tray_icon(false, true)))
            .map_err(|err| user_error("暂时无法显示托盘提醒，请稍候再试", err))?;
    } else {
        #[cfg(target_os = "macos")]
        tray.set_icon_templated(Some(compose_tray_icon(true, false)))
            .map_err(|err| user_error("暂时无法恢复托盘图标，请稍候再试", err))?;
        #[cfg(not(target_os = "macos"))]
        tray.set_icon(Some(compose_tray_icon(false, false)))
            .map_err(|err| user_error("暂时无法恢复托盘图标，请稍候再试", err))?;
    }
    tray.set_tooltip(Some(tooltip))
        .map_err(|err| user_error("暂时无法更新托盘提示，请稍候再试", err))
}

#[tauri::command]
pub fn set_tray_attention(
    app: AppHandle,
    alert: bool,
    tooltip: Option<String>,
) -> Result<(), String> {
    let fallback = if alert {
        "GPTBox · 有待处理提醒"
    } else {
        "GPTBox"
    };
    let tooltip = tooltip
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string());
    let tooltip = tooltip.chars().take(128).collect::<String>();
    apply_tray_icon(&app, alert, &tooltip)
}

#[tauri::command]
pub fn open_tray_popover(app: AppHandle, tab: Option<String>) -> Result<(), String> {
    show_tray_popover_at_tab(&app, TrayTab::from_opt_str(tab.as_deref()), None)
}

#[tauri::command]
pub async fn open_workbench_window(
    app: AppHandle,
    target_view: Option<String>,
) -> Result<(), String> {
    let worker_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        focus_workbench(&worker_app, target_view.as_deref())
    })
    .await
    .map_err(|e| user_error("工作台打开中断，请稍候再试", e))
    .and_then(|result| result);
    if let Err(err) = &result {
        lock_tray_popover_size(&app);
        show_window_error(&app, err);
    }
    result
}

#[tauri::command]
pub fn close_gptbox_safely(app: AppHandle, sidecar: State<'_, SidecarManager>) {
    mark_exiting();
    sidecar.shutdown();
    app.exit(0);
}

#[tauri::command]
pub fn close_omnibox_safely(app: AppHandle, sidecar: State<'_, SidecarManager>) {
    close_gptbox_safely(app, sidecar);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tray_navigation_cannot_load_the_workbench_after_an_open_failure() {
        for origin in [
            #[cfg(debug_assertions)]
    "http://localhost:5173",
            #[cfg(debug_assertions)]
    "http://127.0.0.1:5173",
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
        ] {
            let tray = tauri::Url::parse(&format!("{origin}/?surface=tray&tab=usage")).unwrap();
            let workbench =
                tauri::Url::parse(&format!("{origin}/?surface=workbench&view=ledger")).unwrap();
            let default = tauri::Url::parse(origin).unwrap();
            assert!(window_accepts_url(TRAY_WINDOW_LABEL, &tray));
            assert!(!window_accepts_url(TRAY_WINDOW_LABEL, &workbench));
            assert!(!window_accepts_url(TRAY_WINDOW_LABEL, &default));
            assert!(window_accepts_url(WORKBENCH_WINDOW_LABEL, &workbench));
            assert!(window_accepts_url(WORKBENCH_WINDOW_LABEL, &default));
            assert!(!window_accepts_url(WORKBENCH_WINDOW_LABEL, &tray));
            assert!(!window_accepts_url("not-a-window", &workbench));
            assert!(!window_accepts_url("not-a-window", &default));
        }
    }

    #[test]
    fn navigation_guard_checks_origin_and_known_window_labels() {
        let foreign = tauri::Url::parse("https://evil.example/?surface=workbench").unwrap();
        assert!(!window_accepts_url(WORKBENCH_WINDOW_LABEL, &foreign));
        assert!(!window_accepts_url(TRAY_WINDOW_LABEL, &foreign));
        assert!(!window_accepts_url("main", &foreign));
        let preview = tauri::Url::parse("http://127.0.0.1:4173/?surface=workbench").unwrap();
        assert!(!window_accepts_url(WORKBENCH_WINDOW_LABEL, &preview));
        let userinfo =
            tauri::Url::parse("http://user:secret@127.0.0.1:5173/?surface=workbench").unwrap();
        assert!(!window_accepts_url(WORKBENCH_WINDOW_LABEL, &userinfo));
        let main = tauri::Url::parse("tauri://localhost/?surface=main").unwrap();
        assert!(window_accepts_url("main", &main));
        assert!(!window_accepts_url("main", &foreign));
        assert!(!window_accepts_url(
            "main",
            &tauri::Url::parse("tauri://localhost/?surface=workbench").unwrap()
        ));
        let tray_label =
            tauri::Url::parse("https://tauri.localhost/?surface=tray-popover").unwrap();
        assert!(window_accepts_url(TRAY_WINDOW_LABEL, &tray_label));
        assert!(!window_accepts_url(WORKBENCH_WINDOW_LABEL, &tray_label));
        assert!(!window_accepts_url(
            TRAY_WINDOW_LABEL,
            &tauri::Url::parse("tauri://localhost.evil/?surface=tray").unwrap()
        ));
        assert!(!window_accepts_url(
            WORKBENCH_WINDOW_LABEL,
            &tauri::Url::parse("http://localhost:5174/?surface=workbench").unwrap()
        ));
    }

    #[test]
    fn workbench_whitelist_allows_only_four_pages_and_rejects_removed_views() {
        for view in ["overview", "ledger", "more", "about"] {
            assert_eq!(workbench_view(Some(view)), Some(view));
            assert_eq!(require_workbench_view(Some(view)).unwrap(), Some(view));
            let url =
                tauri::Url::parse(&format!("tauri://localhost{}", workbench_url(Some(view))))
                    .unwrap();
            assert!(window_accepts_url(WORKBENCH_WINDOW_LABEL, &url));
            assert_eq!(
                url.query_pairs().find(|(key, _)| key == "view").unwrap().1,
                view
            );
        }
        assert_eq!(require_workbench_view(None).unwrap(), None);
        assert_eq!(workbench_url(None), "/?surface=workbench");

        for removed in [
            "accounts",
            "recall",
            "handoff",
            "settings",
            "",
            "more&surface=tray",
        ] {
            assert_eq!(workbench_view(Some(removed)), None, "{removed}");
            assert_eq!(
                workbench_url(Some(removed)),
                "/?surface=workbench",
                "{removed}"
            );
            let err = require_workbench_view(Some(removed)).unwrap_err();
            assert!(err.contains("GPTBox"), "{err}");
        }

        let check = tauri::Url::parse(&format!(
            "tauri://localhost{}",
            workbench_target_url(Some("about"), Some("check-updates"))
        ))
        .unwrap();
        assert!(window_accepts_url(WORKBENCH_WINDOW_LABEL, &check));
        assert_eq!(
            check
                .query_pairs()
                .find(|(key, _)| key == "action")
                .unwrap()
                .1,
            "check-updates"
        );
        assert_eq!(
            workbench_target_url(Some("about"), Some("https://evil.example")),
            "/?surface=workbench&view=about"
        );
    }

    #[test]
    fn menu_commands_route_gravitybox_style_tray_and_macos_items() {
        assert_eq!(
            resolve_menu_command("tray_open_workbench"),
            Some(MenuCommand::OpenWorkbench)
        );
        assert_eq!(
            resolve_menu_command("bring_workbench_front"),
            Some(MenuCommand::OpenWorkbench)
        );
        assert_eq!(
            resolve_menu_command("nav_overview"),
            Some(MenuCommand::NavOverview)
        );
        assert_eq!(
            resolve_menu_command("tray_nav_overview"),
            Some(MenuCommand::NavOverview)
        );
        assert_eq!(
            resolve_menu_command("nav_ledger"),
            Some(MenuCommand::NavLedger)
        );
        assert_eq!(
            resolve_menu_command("tray_nav_ledger"),
            Some(MenuCommand::NavLedger)
        );
        assert_eq!(
            resolve_menu_command("open_settings"),
            Some(MenuCommand::OpenSettings)
        );
        assert_eq!(
            resolve_menu_command("tray_open_settings"),
            Some(MenuCommand::OpenSettings)
        );
        assert_eq!(
            resolve_menu_command("open_about"),
            Some(MenuCommand::OpenAbout)
        );
        assert_eq!(
            resolve_menu_command("tray_open_about"),
            Some(MenuCommand::OpenAbout)
        );
        assert_eq!(
            resolve_menu_command("open_chatgpt"),
            Some(MenuCommand::OpenChatgpt)
        );
        assert_eq!(
            resolve_menu_command("tray_open_chatgpt"),
            Some(MenuCommand::OpenChatgpt)
        );
        assert_eq!(
            resolve_menu_command("check_updates"),
            Some(MenuCommand::CheckUpdates)
        );
        assert_eq!(
            resolve_menu_command("tray_check_updates"),
            Some(MenuCommand::CheckUpdates)
        );
        assert_eq!(resolve_menu_command("quit_gptbox"), Some(MenuCommand::Quit));
        assert_eq!(
            resolve_menu_command("tray_quit_gptbox"),
            Some(MenuCommand::Quit)
        );
        assert_eq!(resolve_menu_command("unknown_item"), None);

        assert_eq!(TrayTab::from_opt_str(None), TrayTab::Usage);
        assert_eq!(TrayTab::from_opt_str(Some("usage")), TrayTab::Usage);
        assert_eq!(TrayTab::from_opt_str(Some(" Usage ")), TrayTab::Usage);
        assert_eq!(TrayTab::from_opt_str(Some("quota")), TrayTab::Quota);
        assert_eq!(TrayTab::from_opt_str(Some("quotas")), TrayTab::Quota);
        assert_eq!(TrayTab::from_opt_str(Some(" QUOTA ")), TrayTab::Quota);
        assert_eq!(TrayTab::from_opt_str(Some("overview")), TrayTab::Overview);
        assert_eq!(TrayTab::from_opt_str(Some("all")), TrayTab::Overview);
        assert_eq!(TrayTab::from_opt_str(Some("codex")), TrayTab::Codex);
        assert_eq!(TrayTab::from_opt_str(Some("chatgpt")), TrayTab::Codex);
        assert_eq!(TrayTab::from_opt_str(Some("unknown")), TrayTab::Usage);
        assert_eq!(TrayTab::Usage.as_str(), "usage");
        assert_eq!(TrayTab::Quota.as_str(), "quota");
        assert_eq!(TrayTab::Overview.as_str(), "overview");
        assert_eq!(TrayTab::Codex.as_str(), "codex");
    }

    #[test]
    fn tray_template_icon_is_64x64_monochrome_alpha() {
        let icon = build_gptbox_tray_rgba_icon(true);
        assert_eq!(icon.width(), 64);
        assert_eq!(icon.height(), 64);
        let rgba = icon.rgba();
        assert_eq!(rgba.len(), 64 * 64 * 4);

        for chunk in rgba.chunks_exact(4) {
            assert_eq!((chunk[0], chunk[1], chunk[2]), (0, 0, 0));
        }
        let alpha_at = |x: usize, y: usize| rgba[(y * 64 + x) * 4 + 3];
        assert_eq!(alpha_at(0, 0), 0);
        assert_eq!(alpha_at(63, 63), 0);
        // Center isometric Box core is opaque inside the blossom hexagon
        assert_eq!(alpha_at(32, 32), 255);
        // Emblem has both opaque petals and clean negative space
        let opaque = rgba.chunks_exact(4).filter(|px| px[3] == 255).count();
        let transparent = rgba.chunks_exact(4).filter(|px| px[3] == 0).count();
        assert!(opaque > 400);
        assert!(transparent > 1500);
    }

    #[test]
    fn non_template_icon_has_light_fill_and_dark_edges() {
        let icon = build_gptbox_tray_rgba_icon(false);
        assert!(icon
            .rgba()
            .chunks_exact(4)
            .any(|px| px[3] == 255 && px[0] == 245));
        assert!(icon
            .rgba()
            .chunks_exact(4)
            .any(|px| px[3] > 0 && px[0] == 35));
        assert_eq!(icon.rgba()[3], 0);
    }

    #[test]
    fn attention_dot_is_antialiased_in_the_top_right() {
        let plain = compose_tray_icon(true, false);
        let alert = compose_tray_icon(true, true);
        let rgba = alert.rgba();
        let at = |x: usize, y: usize| {
            let idx = (y * 64 + x) * 4;
            [rgba[idx], rgba[idx + 1], rgba[idx + 2], rgba[idx + 3]]
        };
        assert_eq!(
            at(50, 13),
            [ATTENTION_RGB[0], ATTENTION_RGB[1], ATTENTION_RGB[2], 255]
        );
        assert_eq!(at(0, 63), [0, 0, 0, 0]);
        assert_eq!(at(32, 32)[3], plain.rgba()[(32 * 64 + 32) * 4 + 3]);
        assert!(rgba
            .chunks_exact(4)
            .any(|pixel| { pixel[3] > 0 && pixel[3] < 255 && pixel[0] > pixel[2] }));
    }

    #[test]
    fn popover_avoids_taskbars_on_high_dpi_and_negative_origin_monitors() {
        let position = popover_position(
            PhysicalPosition::new(3800.0, 2140.0),
            PhysicalPosition::new(0, 60),
            tauri::PhysicalSize::new(3840, 2020),
            2.0,
        );
        assert_eq!(position, PhysicalPosition::new(3080, 1064));
        let position = popover_position(
            PhysicalPosition::new(-1900.0, 10.0),
            PhysicalPosition::new(-1920, 30),
            tauri::PhysicalSize::new(1920, 1010),
            1.0,
        );
        assert_eq!(position, PhysicalPosition::new(-1912, 38));
    }

    #[test]
    fn gravitybox_window_geometry_and_vibrancy_match_tauri_config() {
        assert_eq!(TRAY_POPOVER_WIDTH, 372.0);
        assert_eq!(TRAY_POPOVER_HEIGHT, 500.0);
        assert_eq!(TRAY_POPOVER_CORNER_RADIUS, 16.0);
        assert_eq!(WORKBENCH_WIDTH, 1000.0);
        assert_eq!(WORKBENCH_HEIGHT, 690.0);
        assert_eq!(WORKBENCH_MIN_WIDTH, 860.0);
        assert_eq!(WORKBENCH_MIN_HEIGHT, 560.0);

        let wb_effects = workbench_vibrancy_effects();
        assert_eq!(
            wb_effects.effects,
            vec![tauri::window::Effect::UnderWindowBackground]
        );
        assert_eq!(wb_effects.state, None);
        assert_eq!(wb_effects.radius, None);

        let tray_effects = tray_popover_vibrancy_effects();
        assert_eq!(tray_effects.effects, vec![tauri::window::Effect::Popover]);
        assert_eq!(tray_effects.state, None);
        assert_eq!(tray_effects.radius, Some(16.0));

        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let windows = conf["app"]["windows"]
            .as_array()
            .expect("app.windows array");
        let wb = windows
            .iter()
            .find(|w| w["label"] == WORKBENCH_WINDOW_LABEL)
            .expect("workbench window config");
        assert_eq!(wb["width"].as_f64(), Some(WORKBENCH_WIDTH));
        assert_eq!(wb["height"].as_f64(), Some(WORKBENCH_HEIGHT));
        assert_eq!(wb["minWidth"].as_f64(), Some(WORKBENCH_MIN_WIDTH));
        assert_eq!(wb["minHeight"].as_f64(), Some(WORKBENCH_MIN_HEIGHT));
        assert_eq!(wb["titleBarStyle"].as_str(), Some("Overlay"));
        assert_eq!(wb["hiddenTitle"].as_bool(), Some(true));

        let tray = windows
            .iter()
            .find(|w| w["label"] == TRAY_WINDOW_LABEL)
            .expect("tray-popover window config");
        assert_eq!(tray["url"].as_str(), Some("/?surface=tray&tab=usage"));
        assert_eq!(tray["width"].as_f64(), Some(TRAY_POPOVER_WIDTH));
        assert_eq!(tray["height"].as_f64(), Some(TRAY_POPOVER_HEIGHT));
        assert_eq!(tray["minWidth"].as_f64(), Some(TRAY_POPOVER_WIDTH));
        assert_eq!(tray["maxWidth"].as_f64(), Some(TRAY_POPOVER_WIDTH));
        assert_eq!(tray["minHeight"].as_f64(), Some(TRAY_POPOVER_HEIGHT));
        assert_eq!(tray["maxHeight"].as_f64(), Some(TRAY_POPOVER_HEIGHT));
        assert_eq!(tray["transparent"].as_bool(), Some(true));
        assert_eq!(tray["decorations"].as_bool(), Some(false));
    }
}
