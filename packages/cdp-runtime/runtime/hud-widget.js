/**
 * GPTBox three-capsule Open Shadow DOM HUD.
 * Injected into an Isolated World for Cursor, Antigravity and ChatGPT.app / com.openai.codex.
 * Packet order: drop if sessionRevision is older, or same revision with metricsSequence <= last.
 */
(function gptboxHudWidget(global) {
  'use strict';
  const KEY = '__GPTBOX_HUD_V1__';
  const boot = global.__GPTBOX_HUD_BOOT__ || {};
  const selectors = boot.selectors || {};
  if (!['antigravity', 'codex', 'cursor-grok'].includes(boot.host)) return;
  const host = boot.host;
  function normalizeHudLocale(input) {
    if (typeof input !== 'string') return 'zh-Hans';
    const cleaned = input.trim().replace(/_/g, '-').toLowerCase();
    if (cleaned === 'en' || cleaned.startsWith('en-')) return 'en';
    return 'zh-Hans';
  }
  let language = normalizeHudLocale(boot.locale || boot.language || boot.languageMode || 'zh-Hans');
  const en = () => language === 'en';
  const bindingEpoch = Math.random().toString(36).slice(2);
  let nextBinding = 0;

  function acceptMetricsPacket(prev, next) {
    if (!next || !Number.isSafeInteger(next.sessionRevision) || !Number.isSafeInteger(next.metricsSequence)) return false;
    if (next.sessionRevision < 0 || next.metricsSequence < 0) return false;
    if (!prev) return true;
    if (next.sessionRevision < prev.sessionRevision) return false;
    if (next.sessionRevision === prev.sessionRevision && next.metricsSequence <= prev.metricsSequence) return false;
    return true;
  }

  function compactNumber(n) {
    if (n == null || !Number.isFinite(n) || n < 0) return '—';
    const units = ['', 'K', 'M', 'B', 'T'];
    let unit = 0;
    while (n >= 1000 && unit < units.length - 1) { n /= 1000; unit++; }
    let rounded = Number(n.toPrecision(3));
    if (rounded >= 1000 && unit < units.length - 1) { rounded /= 1000; unit++; }
    return String(rounded) + units[unit];
  }

  function formatDuration(sec) {
    if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
    const seconds = Math.round(sec), hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), rest = seconds % 60;
    if (!seconds) return en() ? '0s' : '0秒';
    return (hours ? hours + (en() ? 'h' : '小时') : '') + (minutes ? minutes + (en() ? 'm' : '分') : '') + (rest ? rest + (en() ? 's' : '秒') : '');
  }
  function formatCompactTurn(sec) {
    if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
    const rounded = Math.round(sec), hours = Math.floor(rounded / 3600), minutes = Math.floor(rounded % 3600 / 60);
    return (en() ? 'Turn ' : '本轮 ') + (rounded < 60 ? rounded + (en() ? 's' : '秒') : hours ? hours + (en() ? 'h' : '小时') + (minutes ? minutes + (en() ? 'm' : '分') : '') : minutes + (en() ? 'm' : '分'));
  }

  function formatPercent(ratio, approx) {
    if (ratio == null || !Number.isFinite(ratio)) return '—';
    const pct = Math.round(Math.max(0, ratio) * 100);
    return (approx ? '~' : '') + pct + '%';
  }

const COMPACT_NUMBER_TIERS = [
    ['K', 1e3],
    ['M', 1e6],
    ['B', 1e9],
];
/**
 * 格式化常驻 HUD 胶囊精简数字（四舍五入；<1K 展示整数；>=1K 最多保留 1 位小数并去尾零，>=99.95 取整，>=999.5 自动进位 K/M/B）。
 */
function compactBarNumber(value) {
    if (!Number.isFinite(value) || value <= 0)
        return '0';
    const rounded = Math.round(value);
    if (rounded < 1000)
        return String(rounded);
    for (let i = 0; i < COMPACT_NUMBER_TIERS.length; i++) {
        const [unit, divisor] = COMPACT_NUMBER_TIERS[i];
        const unitVal = rounded / divisor;
        if (unitVal >= 999.5 && i < COMPACT_NUMBER_TIERS.length - 1)
            continue;
        if (unitVal < 99.95)
            return `${Number(unitVal.toFixed(1))}${unit}`;
        return `${Math.round(unitVal)}${unit}`;
    }
    return String(rounded);
}
/**
 * 格式化详情卡片紧凑计数（四舍五入；<1K 展示整数；>=1K 保留 significantDigits 位有效数字并去尾零且支持 K/M/B 进位）。
 */
function compactRate(value) {
    if (!Number.isFinite(value) || value <= 0)
        return '0';
    if (value < 9.995)
        return String(Number(value.toFixed(2)));
    if (value < 99.95)
        return String(Number(value.toFixed(1)));
    if (value < 999.5)
        return String(Math.round(value));
    return compactNumber(Math.round(value), 3);
}
/**
 * 格式化最多保留 fractionDigits 位小数的简约数字（去除多余尾零，如 15.50 -> 15.5、0.00 -> 0）。
 */
function compactDecimal(value, fractionDigits = 2) {
    if (!Number.isFinite(value) || value <= 0)
        return '0';
    const digits = Math.max(0, Math.min(20, Math.floor(fractionDigits)));
    if (digits === 0)
        return String(Math.round(value) || 0);
    const rounded = Number(value.toFixed(digits));
    if (Object.is(rounded, -0) || rounded === 0)
        return '0';
    return String(rounded);
}
/**
 * 格式化简约百分比（>=99.95% 取整；>=1% 最多 1 位小数去尾零；(0, 1)% 最多 2 位小数或 2 位有效数字去尾零）。
 */
function compactPercent(ratio, _significantDigits = 3) {
    if (!Number.isFinite(ratio) || ratio <= 0)
        return '0%';
    const percent = ratio * 100;
    if (percent >= 99.95)
        return `${Math.round(percent)}%`;
    if (percent >= 1)
        return `${Number(percent.toFixed(1))}%`;
    if (percent >= 0.01)
        return `${Number(percent.toFixed(2))}%`;
    const sig = Number(percent.toPrecision(2));
    const decimals = Math.min(20, Math.max(0, -Math.floor(Math.log10(sig)) + 2));
    const text = sig.toFixed(decimals).replace(/\.?0+$/, '');
    return `${text === '0' || !text ? String(sig) : text}%`;
}
/**
 * 格式化简约估算美元金额（0 显示 $0；微额保留至多 4/6 位有效小数并去尾零；常规保留至多 2 位小数去尾零；>=1000 进位 K/M/B）。
 */
function compactUsd(usd) {
    if (!Number.isFinite(usd) || usd < 0)
        return '—';
    if (usd === 0)
        return '$0';
    if (usd < 0.01) {
        const r4 = Number(usd.toFixed(4));
        if (r4 > 0)
            return `~$${String(r4)}`;
        const s6 = usd.toFixed(6).replace(/\.?0+$/, '');
        if (s6 && s6 !== '0')
            return `~$${s6}`;
        return '$0';
    }
    if (usd < 999.995) {
        return `~$${String(Number(usd.toFixed(2)))}`;
    }
    return `~$${compactNumber(Math.round(usd), 3)}`;
}
  const formatUsd = compactUsd;

  // GravityBox HUD_STYLES_CSS, with approval-wait states and host adapters below.
  const CSS = `
:host {
  --hud-space-compact: 6px;
  --hud-radius-card: 12px;
  /* ==================== 浅色模式 (Antigravity Light Theme) ==================== */
  --hud-dock-bg: rgba(10, 10, 12, 0.032);
  --hud-dock-border: rgba(10, 10, 12, 0.075);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.88);
  --hud-bg-active: #FFFFFF;
  --hud-border: transparent;
  --hud-border-hover: rgba(10, 10, 12, 0.07);
  --hud-seg-shadow-hover: 0 1px 2.5px rgba(10, 10, 12, 0.06);
  --hud-text-primary: #0A0A0C;
  --hud-text-secondary: #52525B;
  --hud-text-muted: #71717A;
  --hud-popover-bg: #FFFFFF;
  --hud-popover-border: rgba(10, 10, 12, 0.085);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.12), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 rgba(255, 255, 255, 0.72);
  --hud-badge-bg: rgba(10, 10, 12, 0.045);
  --hud-divider: rgba(10, 10, 12, 0.08);
  --hud-progress-track: rgba(10, 10, 12, 0.065);

  /* Antigravity 原生品牌语义色 (Zenith Blue & Sky Cyan) */
  --hud-accent-blue: #3186FF;
  --hud-breathe-glow: rgba(49, 134, 255, 0.55);
  --hud-breathe-glow-end: rgba(49, 134, 255, 0);
  --hud-seg-sys-color: #3186FF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #10B981;
  /* 与原生 App / 菜单栏 accessibleWarningColor (#B45309) / accessibleDangerColor (#B91C1C) 同色系 */
  --hud-warn-color: #B45309;
  --hud-danger-color: #B91C1C;
  --hud-compaction-low-bg: var(--hud-accent-blue);
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(49, 134, 255, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #D97706 0%, #B45309 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(180, 83, 9, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-danger-bg: linear-gradient(180deg, #DC2626 0%, #B91C1C 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 2px rgba(185, 28, 28, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-role-badge-bg: rgba(10, 10, 12, 0.055);
  --hud-role-badge-fg: #52525B;

  /* 骨架屏扫描动效 Tokens (Light) */
  --hud-skeleton-base: rgba(10, 10, 12, 0.04);
  --hud-skeleton-highlight: rgba(10, 10, 12, 0.10);

  display: flex;
  justify-content: center;
  align-items: center;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  box-sizing: border-box;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
}

:host-context(body.theme-dark),
:host-context(html.dark),
:host-context([data-theme="dark"]),
:host([data-theme="dark"]) {
  /* ==================== 深色模式 (Antigravity Dark Theme) ==================== */
  --hud-dock-bg: rgba(255, 255, 255, 0.04);
  --hud-dock-border: rgba(255, 255, 255, 0.085);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.085);
  --hud-bg-active: rgba(255, 255, 255, 0.12);
  --hud-border: transparent;
  --hud-border-hover: rgba(255, 255, 255, 0.10);
  --hud-seg-shadow-hover: 0 1px 3px rgba(0, 0, 0, 0.35);
  --hud-text-primary: #F4F4F6;
  --hud-text-secondary: #A1A1AA;
  --hud-text-muted: #8E8E98;
  --hud-popover-bg: #16171B;
  --hud-popover-border: rgba(255, 255, 255, 0.10);
  --hud-popover-shadow: 0 16px 40px -6px rgba(0, 0, 0, 0.60), 0 6px 16px rgba(0, 0, 0, 0.40), inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
  --hud-badge-bg: rgba(255, 255, 255, 0.07);
  --hud-divider: rgba(255, 255, 255, 0.09);
  --hud-progress-track: rgba(255, 255, 255, 0.10);

  /* Antigravity 原生品牌语义色 (Dark) */
  --hud-accent-blue: #589BFF;
  --hud-breathe-glow: rgba(88, 155, 255, 0.55);
  --hud-breathe-glow-end: rgba(88, 155, 255, 0);
  --hud-seg-sys-color: #589BFF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #34D399;
  /* 与原生 App / 菜单栏 Dark systemOrange (#FF9F0A) / systemRed (#FF453A) 同色系 */
  --hud-warn-color: #FF9F0A;
  --hud-danger-color: #FF453A;
  --hud-compaction-low-bg: var(--hud-accent-blue);
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(37, 99, 235, 0.32), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #FF9F0A 0%, #D97706 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(217, 119, 6, 0.34), inset 0 0.5px 0 rgba(255, 255, 255, 0.28);
  --hud-compaction-danger-bg: linear-gradient(180deg, #FF453A 0%, #DC2626 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 3px rgba(239, 68, 68, 0.36), inset 0 0.5px 0 rgba(255, 255, 255, 0.26);
  --hud-role-badge-bg: rgba(255, 255, 255, 0.08);
  --hud-role-badge-fg: #A1A1AA;

  /* 骨架屏扫描动效 Tokens (Dark) */
  --hud-skeleton-base: rgba(255, 255, 255, 0.05);
  --hud-skeleton-highlight: rgba(255, 255, 255, 0.13);
}

/* HR-10 / CE-13: 标准后置显式浅色覆写块（双属性提高特异性至 (0,3,0)，压过 :host-context(html.dark) 的 (0,2,1)） */
:host([data-theme="light"]),
:host([data-theme="light"][data-theme="light"]) {
  --hud-dock-bg: rgba(10, 10, 12, 0.032);
  --hud-dock-border: rgba(10, 10, 12, 0.075);
  --hud-dock-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.65);
  --hud-bg: transparent;
  --hud-bg-hover: rgba(255, 255, 255, 0.88);
  --hud-bg-active: #FFFFFF;
  --hud-border: transparent;
  --hud-border-hover: rgba(10, 10, 12, 0.07);
  --hud-seg-shadow-hover: 0 1px 2.5px rgba(10, 10, 12, 0.06);
  --hud-text-primary: #0A0A0C;
  --hud-text-secondary: #52525B;
  --hud-text-muted: #71717A;
  --hud-popover-bg: #FFFFFF;
  --hud-popover-border: rgba(10, 10, 12, 0.085);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.12), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 rgba(255, 255, 255, 0.72);
  --hud-badge-bg: rgba(10, 10, 12, 0.045);
  --hud-divider: rgba(10, 10, 12, 0.08);
  --hud-progress-track: rgba(10, 10, 12, 0.065);

  --hud-accent-blue: #3186FF;
  --hud-breathe-glow: rgba(49, 134, 255, 0.55);
  --hud-breathe-glow-end: rgba(49, 134, 255, 0);
  --hud-seg-sys-color: #3186FF;
  --hud-seg-tool-color: #38BDF8;
  --hud-seg-msg-color: #10B981;
  --hud-warn-color: #B45309;
  --hud-danger-color: #B91C1C;
  --hud-compaction-low-bg: var(--hud-accent-blue);
  --hud-compaction-low-fg: #FFFFFF;
  --hud-compaction-low-border: transparent;
  --hud-compaction-low-shadow: 0 1px 2px rgba(49, 134, 255, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-warn-bg: linear-gradient(180deg, #D97706 0%, #B45309 100%);
  --hud-compaction-warn-fg: #FFFFFF;
  --hud-compaction-warn-border: transparent;
  --hud-compaction-warn-shadow: 0 1px 2px rgba(180, 83, 9, 0.28), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-compaction-danger-bg: linear-gradient(180deg, #DC2626 0%, #B91C1C 100%);
  --hud-compaction-danger-fg: #FFFFFF;
  --hud-compaction-danger-border: transparent;
  --hud-compaction-danger-shadow: 0 1px 2px rgba(185, 28, 28, 0.30), inset 0 0.5px 0 rgba(255, 255, 255, 0.24);
  --hud-role-badge-bg: rgba(10, 10, 12, 0.055);
  --hud-role-badge-fg: #52525B;

  --hud-skeleton-base: rgba(10, 10, 12, 0.04);
  --hud-skeleton-highlight: rgba(10, 10, 12, 0.10);
}

/* 原生主题联动：仅当 syncTheme() 通过极性/实色/对比度守卫后注入 data-theme-sync="native" 激活 */
:host([data-theme="light"][data-theme-sync="native"]) {
  --hud-popover-bg: color-mix(in srgb, var(--background, var(--onyx-raised, var(--card, #FFFFFF))) 90%, var(--onyx-raised, var(--card, #FFFFFF)));
  --hud-popover-border: color-mix(in srgb, var(--foreground, #0A0A0C) 11%, transparent);
  --hud-popover-shadow: 0 12px 32px -4px rgba(10, 10, 12, 0.13), 0 4px 12px -2px rgba(10, 10, 12, 0.06), inset 0 0.5px 0 color-mix(in srgb, #ffffff 78%, transparent);
  --hud-text-primary: var(--foreground, #0A0A0C);
  --hud-text-secondary: var(--secondary-foreground, var(--muted-foreground, #52525B));
  --hud-text-muted: var(--muted-foreground, #71717A);
  --hud-dock-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 3.8%, transparent);
  --hud-dock-border: var(--border, color-mix(in srgb, var(--foreground, #0A0A0C) 7.5%, transparent));
  --hud-dock-shadow: inset 0 1px 0 color-mix(in srgb, #ffffff 65%, transparent);
  --hud-bg-hover: color-mix(in srgb, var(--hud-popover-bg) 92%, #ffffff);
  --hud-bg-active: var(--hud-popover-bg);
  --hud-border-hover: color-mix(in srgb, var(--foreground, #0A0A0C) 11%, transparent);
  --hud-badge-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 5%, transparent);
  --hud-divider: var(--border, color-mix(in srgb, var(--foreground, #0A0A0C) 8%, transparent));
  --hud-progress-track: color-mix(in srgb, var(--foreground, #0A0A0C) 7%, transparent);
  --hud-role-badge-bg: color-mix(in srgb, var(--foreground, #0A0A0C) 5.5%, transparent);
  --hud-role-badge-fg: var(--secondary-foreground, var(--muted-foreground, #52525B));
  --hud-skeleton-base: color-mix(in srgb, var(--foreground, #0A0A0C) 4%, transparent);
  --hud-skeleton-highlight: color-mix(in srgb, var(--foreground, #0A0A0C) 10%, transparent);
}

:host([data-theme="dark"][data-theme-sync="native"]) {
  --hud-popover-bg: var(--onyx-raised, var(--card, #16171B));
  --hud-popover-border: var(--card-border, var(--border, rgba(255, 255, 255, 0.10)));
  --hud-popover-shadow: 0 16px 40px -6px rgba(0, 0, 0, 0.60), 0 6px 16px rgba(0, 0, 0, 0.40), inset 0 0.5px 0 color-mix(in srgb, var(--foreground, #FFFFFF) 10%, transparent);
  --hud-text-primary: var(--foreground, #F4F4F6);
  --hud-text-secondary: var(--secondary-foreground, var(--muted-foreground, #A1A1AA));
  --hud-text-muted: var(--muted-foreground, #8E8E98);
  --hud-dock-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 4.5%, transparent);
  --hud-dock-border: var(--border, color-mix(in srgb, var(--foreground, #FFFFFF) 8.5%, transparent));
  --hud-dock-shadow: inset 0 1px 0 color-mix(in srgb, var(--foreground, #FFFFFF) 4%, transparent);
  --hud-bg-hover: color-mix(in srgb, var(--foreground, #FFFFFF) 8.5%, transparent);
  --hud-bg-active: color-mix(in srgb, var(--foreground, #FFFFFF) 12%, transparent);
  --hud-border-hover: var(--card-border, var(--border, rgba(255, 255, 255, 0.10)));
  --hud-badge-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 7.5%, transparent);
  --hud-divider: var(--border, color-mix(in srgb, var(--foreground, #FFFFFF) 9%, transparent));
  --hud-progress-track: color-mix(in srgb, var(--foreground, #FFFFFF) 10%, transparent);
  --hud-role-badge-bg: color-mix(in srgb, var(--foreground, #FFFFFF) 8%, transparent);
  --hud-role-badge-fg: var(--secondary-foreground, var(--muted-foreground, #A1A1AA));
  --hud-skeleton-base: color-mix(in srgb, var(--foreground, #FFFFFF) 5%, transparent);
  --hud-skeleton-highlight: color-mix(in srgb, var(--foreground, #FFFFFF) 13%, transparent);
}

@keyframes hud-shimmer {
  0% { background-position: -200% 0; }
  100% { background-position: 200% 0; }
}

@keyframes hud-breathe-dot {
  0%, 100% {
    transform: scale(1.08);
    opacity: 1;
    box-shadow: 0 0 0 0 var(--hud-breathe-glow, rgba(49, 134, 255, 0.55));
  }
  50% {
    transform: scale(0.82);
    opacity: 0.28;
    box-shadow: 0 0 0 3.5px var(--hud-breathe-glow-end, rgba(49, 134, 255, 0));
  }
}

:host([data-docked]) {
  position: fixed;
  z-index: 5;
}

:host([data-docked]) .hud-dock-surface {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}

/* Antigravity 原生一体化分段遥测底座 */
.hud-container {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 0;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  overflow: hidden;
  box-sizing: border-box;
  container-type: inline-size;
  container-name: hud;
}

.hud-dock-surface {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  gap: 2px;
  max-width: 100%;
  min-width: 0;
  height: 24px;
  padding: 2px 3px;
  border-radius: 8px;
  background-color: var(--hud-dock-bg);
  border: 1px solid var(--hud-dock-border);
  box-shadow: var(--hud-dock-shadow);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  box-sizing: border-box;
  overflow: hidden;
  pointer-events: auto;
}

.hud-seg-sep {
  width: 1px;
  height: 11px;
  background-color: var(--hud-divider);
  flex-shrink: 0;
  margin: 0 1px;
  pointer-events: none;
}

.capsule {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 18px;
  padding: 0 7px;
  border-radius: 5.5px;
  background-color: var(--hud-bg);
  border: 1px solid var(--hud-border);
  color: var(--hud-text-secondary);
  font-family: "Google Sans Text", "Google Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  font-size: 11px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: -0.005em;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  outline: none;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  box-sizing: border-box;
  overflow: hidden;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
}

.capsule:hover,
.capsule.is-active,
.capsule:focus-visible {
  background-color: var(--hud-bg-hover);
  border-color: var(--hud-border-hover);
  color: var(--hud-text-primary);
  box-shadow: var(--hud-seg-shadow-hover);
}

.capsule:active {
  background-color: var(--hud-bg-active);
}

.capsule.is-skeleton {
  pointer-events: none;
  background: linear-gradient(
    90deg,
    var(--hud-skeleton-base) 25%,
    var(--hud-skeleton-highlight) 50%,
    var(--hud-skeleton-base) 75%
  );
  background-size: 200% 100%;
  animation: hud-shimmer 1.2s infinite linear;
}

.capsule.is-skeleton .capsule-text,
.capsule.is-skeleton .capsule-icon,
.capsule.is-skeleton .capsule-donut,
.capsule.is-skeleton .hud-status-dot,
.capsule.is-skeleton .hud-compaction-badge,
.capsule.is-skeleton .hud-ctx-model-tag,
.capsule.is-skeleton .hud-subagent-tag {
  opacity: 0.35;
}

/* Antigravity 原生状态指示点 (替代秒表图标) */
.hud-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background-color: var(--hud-text-muted);
  flex-shrink: 0;
  margin-right: 5px;
  transition: background-color 150ms ease, box-shadow 150ms ease, opacity 150ms ease;
}

.capsule.is-streaming .hud-status-dot,
.hud-popover.is-streaming .hud-status-dot,
.capsule.is-generating .hud-status-dot,
.hud-popover.is-generating .hud-status-dot {
  background-color: var(--hud-accent-blue);
  opacity: 1;
  animation: none;
}

.capsule.is-executing .hud-status-dot,
.hud-popover.is-executing .hud-status-dot {
  background-color: var(--hud-accent-blue);
  animation: hud-breathe-dot 1.5s ease-in-out infinite;
}

.hud-status-dot.waiting,
.capsule.is-waiting .hud-status-dot,
.hud-popover.is-waiting .hud-status-dot {
  background-color: var(--hud-warn-color);
  opacity: 1;
  animation: hud-breathe-dot 1.5s ease-in-out infinite;
}

.capsule-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  margin-right: 4px;
  color: var(--hud-accent-blue);
  opacity: 0.85;
}

/* 上下文常驻胶囊左侧压缩次数徽章 (0 次隐藏，1 实心品牌蓝 / 2 实心琥珀 / 3+ 实心正红，数字统一纯白) */
.hud-compaction-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 12px;
  height: 12px;
  padding: 0 3px;
  margin-right: 5.5px;
  border-radius: 9999px;
  border: 1px solid var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  box-sizing: border-box;
  box-shadow: var(--hud-compaction-low-shadow);
  transition: background 180ms ease, color 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}

.hud-compaction-badge.is-compaction-low {
  border-color: var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
}

.hud-compaction-badge.is-compaction-warn {
  border-color: var(--hud-compaction-warn-border);
  background: var(--hud-compaction-warn-bg);
  color: var(--hud-compaction-warn-fg);
  box-shadow: var(--hud-compaction-warn-shadow);
}

.hud-compaction-badge.is-compaction-danger {
  border-color: var(--hud-compaction-danger-border);
  background: var(--hud-compaction-danger-bg);
  color: var(--hud-compaction-danger-fg);
  box-shadow: var(--hud-compaction-danger-shadow);
}

.hud-compaction-badge[hidden] {
  display: none !important;
}

/* 常驻上下文胶囊模型归属短标 (仅 Orchestrator 双阶段或多模型切换时显示) */
.hud-ctx-model-tag {
  display: inline-flex;
  align-items: center;
  margin-right: 5.5px;
  color: var(--hud-text-primary);
  font-size: 10.5px;
  font-weight: 500;
  letter-spacing: -0.01em;
  line-height: 1;
  flex-shrink: 0;
}

.hud-ctx-model-tag[hidden] {
  display: none !important;
}

.hud-ctx-model-full {
  display: inline;
}

.hud-ctx-model-short {
  display: none;
}

/* Antigravity 原生横向微缩计量条 (单色渐深蓝平滑填充) */
.capsule-donut {
  width: 46px;
  height: 8px;
  flex-shrink: 0;
  margin-right: 5.5px;
  transition: width 150ms ease, margin-right 150ms ease;
}

#hud-meter-fill {
  transition: width 350ms cubic-bezier(0.22, 1, 0.36, 1), fill 220ms ease;
}

.capsule-context.has-compaction .capsule-donut,
.capsule-context.has-model-tag .capsule-donut {
  width: 40px;
  margin-right: 5.5px;
}

.capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 36px;
  margin-right: 5px;
}

.capsule-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}

#hud-txt-tokens {
  display: inline-flex;
  align-items: baseline;
  max-width: 100%;
  min-width: 0;
  white-space: nowrap;
}

.hud-tok-total {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.hud-tok-cache {
  display: inline-flex;
  align-items: baseline;
  flex-shrink: 0;
  white-space: nowrap;
}

.hud-cache-dot,
.hud-cache-space {
  white-space: pre;
  flex-shrink: 0;
}

.hud-cache-prefix,
.hud-cache-val {
  flex-shrink: 0;
}

/* ==================== 弹性收缩权重阶梯与保底尺寸 ==================== */
.capsule-context {
  flex-shrink: 0;
  min-width: 0;
  justify-content: flex-start;
  padding: 0 7px;
}

.capsule-session {
  flex-shrink: 1;
  min-width: 28px;
  max-width: 320px;
}

.hud-turn-dur {
  color: inherit;
  font-feature-settings: 'tnum';
  font-variant-numeric: tabular-nums;
}

.hud-subagent-tag {
  display: inline-flex;
  align-items: center;
  gap: 1.5px;
  color: var(--hud-accent-blue);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  vertical-align: -1px;
}

.hud-subagent-tag[hidden] {
  display: none !important;
}

.hud-subagent-sep {
  color: var(--hud-text-muted);
  font-weight: 400;
  white-space: pre;
}

.hud-subagent-icon {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  display: inline-block;
}

.hud-subagent-count {
  font-size: 10.5px;
  line-height: 1;
}

.hud-subagent-count:empty {
  display: none;
}

.capsule-tokens {
  flex-shrink: 2;
  min-width: 28px;
  max-width: 260px;
}

/* 状态 0：中窄过渡 (441px ~ 510px) - 优先折叠 "命中"/"Hit" 冗余词，保住总量与缓存百分比 */
.hud-container.is-mid-compact .hud-cache-label {
  display: none;
}

@container hud (max-width: 510px) {
  .hud-cache-label {
    display: none;
  }
}

/* 状态 1：标准紧凑 (360px ~ 440px) - 隐藏 "命中" 冗余词汇，模型短标缩为单字母徽标，按比例收窄上下文胶囊 */
.hud-container.is-compact .hud-cache-label {
  display: none;
}

.hud-container.is-compact .hud-ctx-model-tag {
  margin-right: 4.5px;
}

.hud-container.is-compact .hud-ctx-model-full {
  display: none;
}

.hud-container.is-compact .hud-ctx-model-short {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 13px;
  padding: 0 3.5px;
  border-radius: 3.5px;
  background-color: var(--hud-badge-bg);
  font-size: 9.5px;
  font-weight: 600;
}

.hud-container.is-compact .capsule-context {
  min-width: 0;
  padding-inline: 6.5px;
}

.hud-container.is-compact .capsule-donut {
  width: 38px;
  margin-right: 5px;
}

.hud-container.is-compact .capsule-context.has-compaction {
  padding-inline: 6.5px;
}

.hud-container.is-compact .capsule-context.has-compaction .capsule-donut,
.hud-container.is-compact .capsule-context.has-model-tag .capsule-donut {
  width: 32px;
  margin-right: 5px;
}

.hud-container.is-compact .capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 28px;
  margin-right: 4.5px;
}

.hud-container.is-compact .hud-compaction-badge {
  margin-right: 5px;
}

@container hud (max-width: 440px) {
  .hud-cache-label {
    display: none;
  }
  .hud-ctx-model-tag {
    margin-right: 4.5px;
  }
  .hud-ctx-model-full {
    display: none;
  }
  .hud-ctx-model-short {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 13px;
    padding: 0 3.5px;
    border-radius: 3.5px;
    background-color: var(--hud-badge-bg);
    font-size: 9.5px;
    font-weight: 600;
  }
  .capsule-context {
    min-width: 0;
    padding-inline: 6.5px;
  }
  .capsule-donut {
    width: 38px;
    margin-right: 5px;
  }
  .capsule-context.has-compaction {
    padding-inline: 6.5px;
  }
  .capsule-context.has-compaction .capsule-donut,
  .capsule-context.has-model-tag .capsule-donut {
    width: 32px;
    margin-right: 5px;
  }
  .capsule-context.has-compaction.has-model-tag .capsule-donut {
    width: 28px;
    margin-right: 4.5px;
  }
  .hud-compaction-badge {
    margin-right: 5px;
  }
}

/* 状态 2：极限紧凑 (< 360px) - 仅保留核心步数、总量与上下文读数，收窄上下文胶囊与进度条 */
.hud-container.is-ultra-compact .hud-ctx-model-tag {
  margin-right: 4px;
}

.hud-container.is-ultra-compact .hud-ctx-model-full {
  display: none;
}

.hud-container.is-ultra-compact .hud-ctx-model-short {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 12.5px;
  padding: 0 3px;
  border-radius: 3.5px;
  background-color: var(--hud-badge-bg);
  font-size: 9px;
  font-weight: 600;
}

.hud-container.is-ultra-compact .capsule-context {
  flex-shrink: 1;
  min-width: 0;
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .capsule {
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .capsule-donut {
  width: 26px;
  margin-right: 4px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction {
  padding-inline: 5.5px;
}

.hud-container.is-ultra-compact .hud-compaction-badge {
  min-width: 11.5px;
  height: 11.5px;
  padding: 0 2.5px;
  font-size: 8.5px;
  margin-right: 4px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction .capsule-donut,
.hud-container.is-ultra-compact .capsule-context.has-model-tag .capsule-donut {
  width: 22px;
  margin-right: 3.5px;
}

.hud-container.is-ultra-compact .capsule-context.has-compaction.has-model-tag .capsule-donut {
  width: 20px;
  margin-right: 3px;
}

.hud-container.is-ultra-compact .hud-turns,
.hud-container.is-ultra-compact .hud-turn-dot,
.hud-container.is-ultra-compact .hud-speed,
.hud-container.is-ultra-compact .hud-tok-cache {
  display: none !important;
}

.hud-container.is-micro-compact .capsule-donut,
.hud-container.is-micro-compact .hud-subagent-sep {
  display: none !important;
}

@container hud (max-width: 359.98px) {
  .hud-ctx-model-tag {
    margin-right: 4px;
  }
  .hud-ctx-model-short {
    height: 12.5px;
    padding: 0 3px;
    font-size: 9px;
  }
  .capsule {
    padding-inline: 5.5px;
  }
  .capsule-context {
    flex-shrink: 1;
    min-width: 0;
    padding-inline: 5.5px;
  }
  .capsule-donut {
    width: 26px;
    margin-right: 4px;
  }
  .capsule-context.has-compaction {
    padding-inline: 5.5px;
  }
  .hud-compaction-badge {
    min-width: 11.5px;
    height: 11.5px;
    padding: 0 2.5px;
    font-size: 8.5px;
    margin-right: 4px;
  }
  .capsule-context.has-compaction .capsule-donut,
  .capsule-context.has-model-tag .capsule-donut {
    width: 22px;
    margin-right: 3.5px;
  }
  .capsule-context.has-compaction.has-model-tag .capsule-donut {
    width: 20px;
    margin-right: 3px;
  }
  .hud-turns,
  .hud-turn-dot,
  .hud-speed,
  .hud-tok-cache {
    display: none !important;
  }
}

@container hud (max-width: 259.98px) {
  .capsule-donut,
  .hud-subagent-sep {
    display: none !important;
  }
}

/* ==================== 向上展开详情卡片 (Antigravity Native Upward Popover) ==================== */
/* 外层定位壳设置 overflow: visible，防止底部 -6px 指示小三角被 overflow 裁切 */
.hud-popover {
  position: fixed;
  display: flex;
  flex-direction: column;
  inset: auto;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  max-width: calc(100vw - 8px);
  max-height: calc(100vh - 8px);
  overflow: visible;
  border-radius: var(--hud-radius-card);
  background-color: var(--hud-popover-bg);
  border: 1px solid var(--hud-popover-border);
  box-shadow: var(--hud-popover-shadow);
  backdrop-filter: blur(16px);
  -webkit-backdrop-filter: blur(16px);
  z-index: 2147483640;
  pointer-events: auto;
  user-select: text;
  -webkit-user-select: text;
  font-family: "Google Sans Text", "Google Sans", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  color: var(--hud-text-primary);
  opacity: 0;
  transform: translateY(4px) scale(0.985);
  transition: opacity 130ms cubic-bezier(0.16, 1, 0.3, 1), transform 130ms cubic-bezier(0.16, 1, 0.3, 1);
}

/* 透明悬停桥接层：消除鼠标从底部状态栏移向 Popover 时跨越 8px 间隙导致的闪烁关闭 */
.hud-popover::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -10px;
  height: 10px;
  background: transparent;
  pointer-events: auto;
}

.hud-popover.is-visible {
  opacity: 1;
  transform: translateY(0) scale(1);
}

@starting-style {
  .hud-popover.is-visible {
    opacity: 0;
    transform: translateY(4px) scale(0.985);
  }
}

.hud-popover[hidden] {
  display: none !important;
}

.hud-popover-inner {
  box-sizing: border-box;
  width: 100%;
  flex: 0 1 auto;
  min-height: 0;
  max-height: calc(var(--hud-popover-max-height, calc(100vh - 8px)) - 2px);
  overflow-y: auto;
  overflow-x: hidden;
  padding: 12px 14px;
  border-radius: var(--hud-radius-card);
}

.hud-popover-arrow {
  position: absolute;
  bottom: -5.5px;
  width: 14px;
  height: 6px;
  transform: translateX(-50%);
  pointer-events: none;
  z-index: 2;
}

.hud-popover.is-downward .hud-popover-arrow {
  bottom: auto;
  top: -5.5px;
  transform: translateX(-50%) rotate(180deg);
}

.hud-popover.is-downward::after {
  bottom: auto;
  top: -10px;
}

.hud-popover-arrow svg {
  display: block;
  width: 14px;
  height: 6px;
}

.hud-popover-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  line-height: 1.25;
}

.hud-popover-title {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--hud-text-primary);
  min-width: 0;
  flex-wrap: wrap;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-title-regular {
  font-weight: 500;
  color: var(--hud-text-secondary);
}

.hud-popover-title-strong {
  font-weight: 600;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
}

#hud-popover-context .hud-popover-header {
  flex-wrap: nowrap;
  gap: 6px;
}

#hud-popover-context .hud-popover-title {
  flex: 1 1 auto;
  min-width: 0;
  gap: 4px;
  flex-wrap: nowrap;
}

#hud-popover-context.is-narrow .hud-popover-header {
  flex-wrap: wrap;
  row-gap: 4px;
}

#hud-popover-context.is-narrow .hud-popover-title {
  flex-wrap: wrap;
}

#hud-popover-context #pop-ctx-prefix {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

#hud-popover-context #pop-ctx-pct,
#hud-popover-context #pop-ctx-capacity {
  flex: 0 0 auto;
  flex-shrink: 0;
  white-space: nowrap;
}

.hud-role-badge {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 5px;
  border-radius: 4px;
  background-color: var(--hud-role-badge-bg);
  color: var(--hud-role-badge-fg);
  font-size: 9.5px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-role-badge[hidden] {
  display: none !important;
}

.hud-popover-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 6.5px;
  border-radius: 6px;
  background-color: var(--hud-badge-bg);
  font-size: 11px;
  font-weight: 600;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  box-sizing: border-box;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-badge-muted {
  display: inline-flex;
  align-items: center;
  padding: 2px 6.5px;
  border-radius: 6px;
  background-color: var(--hud-badge-bg);
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-secondary);
  font-variant-numeric: tabular-nums;
  max-width: 100%;
  box-sizing: border-box;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-divider {
  height: 1px;
  width: 100%;
  background-color: var(--hud-divider);
  margin: 8px 0;
}

.hud-popover-divider-dashed {
  height: 0;
  width: 100%;
  border-top: 1px dashed var(--hud-divider);
  margin: 8px 0;
}

.hud-popover-grid {
  display: flex;
  flex-direction: column;
  gap: var(--hud-space-compact);
}

.hud-popover-row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  line-height: 1.35;
}

.hud-popover-row[hidden] {
  display: none !important;
}

.hud-popover-label {
  display: inline-flex;
  align-items: center;
  gap: var(--hud-space-compact);
  color: var(--hud-text-secondary);
  font-size: 11.5px;
  font-weight: 400;
  flex: 0 1 auto;
  min-width: 0;
  white-space: normal;
  overflow-wrap: anywhere;
}

.hud-popover-val {
  color: var(--hud-text-primary);
  font-size: 11.5px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  flex: 1 1 auto;
  min-width: 0;
  text-align: right;
  white-space: normal;
  overflow-wrap: anywhere;
}

#val-model-dur,
#val-tool-dur,
#val-turn-dur,
#val-ttft,
#val-tps,
#val-ttft-latest,
#val-tps-latest,
#val-est-cost,
#val-cache-saved {
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .capsule,
  .hud-status-dot,
  .hud-popover,
  .hud-progress-seg,
  .hud-stage-bar-fill,
  #hud-meter-fill {
    transition: none !important;
  }
  .capsule.is-skeleton,
  .capsule.is-streaming .hud-status-dot,
  .hud-popover.is-streaming .hud-status-dot,
  .capsule.is-executing .hud-status-dot,
  .hud-popover.is-executing .hud-status-dot,
  .hud-status-dot.waiting,
  .capsule.is-waiting .hud-status-dot,
  .hud-popover.is-waiting .hud-status-dot {
    animation: none !important;
  }
}

/* Antigravity 原生上下文构成进度条 */
.hud-progress-track {
  display: flex;
  flex-direction: row;
  align-items: stretch;
  width: 100%;
  height: 5px;
  border-radius: 9999px;
  background-color: var(--hud-progress-track);
  overflow: hidden;
  margin: 8px 0 10px 0;
}

.hud-progress-seg {
  height: 100%;
  transition: width 180ms ease;
}

.hud-seg-sys {
  background-color: var(--hud-seg-sys-color);
}

.hud-seg-tool {
  background-color: var(--hud-seg-tool-color);
}

.hud-seg-msg {
  background-color: var(--hud-seg-msg-color);
}

.hud-legend-dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.hud-popover-status-note {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--hud-divider);
  font-size: 10.5px;
  color: var(--hud-warn-color);
  line-height: 1.35;
}

.hud-popover-status-note[hidden] {
  display: none !important;
}

/* Popover 3: Orchestrator 双阶段 / 多模型独立上下文对照区 */
.hud-ctx-stages-wrap[hidden] {
  display: none !important;
}

.hud-ctx-stages-divider {
  height: 0;
  width: 100%;
  border-top: 1px dashed var(--hud-divider);
  margin: 8px 0 7px 0;
}

.hud-ctx-stages-title {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--hud-text-muted);
  margin-bottom: 6px;
  line-height: 1.2;
}

.hud-ctx-stages-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.hud-stage-item {
  display: flex;
  flex-direction: column;
  gap: 3.5px;
}

.hud-stage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  row-gap: 2px;
  column-gap: 8px;
  line-height: 1.25;
}

.hud-stage-name {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-secondary);
  flex: 1 1 96px;
  min-width: 0;
  overflow: hidden;
}

.hud-stage-label {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hud-stage-item.is-active .hud-stage-name {
  color: var(--hud-text-primary);
  font-weight: 600;
}

.hud-stage-dot {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  flex-shrink: 0;
  border: 1.25px solid var(--hud-text-muted);
  background: transparent;
  box-sizing: border-box;
}

.hud-stage-item.is-active .hud-stage-dot {
  border-color: transparent;
  background-color: var(--hud-accent-blue);
}

.hud-stage-item.is-pending .hud-stage-dot {
  border-color: transparent;
  background-color: var(--hud-divider);
}

.hud-stage-badge {
  padding: 1px 4.5px;
  border-radius: 4px;
  background-color: var(--hud-badge-bg);
  color: var(--hud-accent-blue);
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.2;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-stage-compaction {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 13px;
  height: 13px;
  padding: 0 3.5px;
  border-radius: 9999px;
  border: 1px solid var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
  letter-spacing: -0.01em;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  box-sizing: border-box;
  flex: 0 0 auto;
  flex-shrink: 0;
}

.hud-stage-compaction.is-compaction-low {
  border-color: var(--hud-compaction-low-border);
  background: var(--hud-compaction-low-bg);
  color: var(--hud-compaction-low-fg);
  box-shadow: var(--hud-compaction-low-shadow);
}

.hud-stage-compaction.is-compaction-warn {
  border-color: var(--hud-compaction-warn-border);
  background: var(--hud-compaction-warn-bg);
  color: var(--hud-compaction-warn-fg);
  box-shadow: var(--hud-compaction-warn-shadow);
}

.hud-stage-compaction.is-compaction-danger {
  border-color: var(--hud-compaction-danger-border);
  background: var(--hud-compaction-danger-bg);
  color: var(--hud-compaction-danger-fg);
  box-shadow: var(--hud-compaction-danger-shadow);
}

.hud-stage-val {
  font-size: 11px;
  font-weight: 500;
  color: var(--hud-text-primary);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
  margin-left: auto;
}

.hud-stage-item.is-pending .hud-stage-val {
  color: var(--hud-text-muted);
  font-weight: 400;
}

.hud-stage-bar-track {
  width: 100%;
  height: 3.5px;
  border-radius: 9999px;
  background-color: var(--hud-progress-track);
  overflow: hidden;
}

.hud-stage-bar-fill {
  height: 100%;
  border-radius: 9999px;
  transition: width 220ms ease, background-color 220ms ease;
  opacity: 0.72;
}

.hud-stage-item.is-active .hud-stage-bar-fill {
  opacity: 1;
}

.hud-theme-probe {
  position: fixed;
  top: 0;
  left: 0;
  width: 0;
  height: 0;
  margin: 0;
  padding: 0;
  border: 0 solid var(--background, transparent);
  overflow: hidden;
  visibility: hidden;
  pointer-events: none;
  background-color: var(--onyx-raised, var(--card, transparent));
  color: var(--foreground, transparent);
}

:host([data-theme="light"]) .hud-theme-probe {
  background-color: color-mix(in srgb, var(--background, var(--onyx-raised, var(--card, #FFFFFF))) 90%, var(--onyx-raised, var(--card, #FFFFFF)));
}

/* Cross-host isolation and native Popover API adapters. */
:host { margin: 4px 0; height: 24px; transform: none; filter: none; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
.capsule { appearance: none; }
.hud-alias { display: none; }
.fill { transition: width 350ms cubic-bezier(.22,1,.36,1), fill 220ms ease; }
.hud-popover-inner { overscroll-behavior: contain; }
.hud-popover.is-scrollable:not(.is-scrolled-bottom) .hud-popover-inner {
  mask-image: linear-gradient(to bottom, #000 calc(100% - 16px), transparent);
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`;

  const COPY = {
    en: {
      title: 'Session overview', details: 'Session telemetry', waiting: 'Waiting for activity', session: 'Session',
      turn: 'Current turn', turns: 'Turns', first: 'First response', latestFirst: 'Latest TTFT', modelTime: 'Model time', toolTime: 'Tool time',
      speed: 'Output speed', latestSpeed: 'Latest speed', agents: 'Subagents',
      usage: 'Token usage', input: 'New input', cacheRead: 'Cache reads', cacheWrite: 'Cache writes', output: 'Output',
      reasoning: 'Reasoning', reasoningAlias: 'Reasoning usage', cache: 'Cache hit rate',
      cost: 'Estimated cost', saved: 'Cache savings', context: 'Context', fill: 'Context used', models: 'Models', compactions: 'Compactions',
      peak: 'Peak context', stepCache: 'Step cache hit', segSys: 'Cached context', segTool: 'New input', segMsg: 'Step output',
      roleMain: 'Main', roleSub: 'Subagent', rolePlan: 'Plan', roleExec: 'Exec', stages: 'Model stages', capacity: 'Used / limit', pending: 'Pending', active: 'Active',
      note: 'Cost is an estimate at public rates, not an account charge.', recent: 'Showing the most recently active local session.',
      newChat: 'New chat', cachePrefix: 'Cache', cacheLabel: ' hit',
      subRunning: ' running', subScheduled: 'Scheduled ', subScheduledTail: '', subSteps: ' steps',
      remoteUnbridged: 'Remote SSH conversation (telemetry unavailable); showing live page state and local timer',
      remoteStale: 'Remote connection interrupted; showing last snapshot',
      cachedNote: 'Cached snapshot', partialNote: 'Partial data',
      remoteFallback: 'SSH · Remote host', remoteObserved: 'Observed ', remoteTiming: 'Remote timing',
    },
    'zh-Hans': {
      title: '会话概览', details: '会话指标', waiting: '等待会话数据', session: '会话',
      turn: '本轮耗时', turns: '轮次', first: '首字延迟', latestFirst: '最近首字延迟', modelTime: '模型耗时', toolTime: '工具耗时',
      speed: '输出速率', latestSpeed: '最近输出速率', agents: '子智能体状态',
      usage: 'Token 用量', input: '未缓存输入', cacheRead: '缓存读取', cacheWrite: '缓存写入', output: '输出 Token',
      reasoning: '思考 / 回复', reasoningAlias: '推理用量', cache: '缓存命中率',
      cost: '等效 API 费用', saved: '缓存节省', context: '上下文', fill: '上下文占用', models: '当前模型', compactions: '压缩次数',
      peak: '峰值上下文', stepCache: '本步缓存命中', segSys: '缓存复用上下文', segTool: '本步新增输入', segMsg: '本步生成输出',
      roleMain: '主会话', roleSub: '子智能体', rolePlan: '规划', roleExec: '执行', stages: '模型阶段', capacity: '已用 / 上限', pending: '待介入', active: '当前',
      note: '费用按公开单价估算，不代表账户实际扣费。', recent: '显示最近活跃的本地会话。',
      newChat: '新对话', cachePrefix: '缓存', cacheLabel: '命中',
      subRunning: ' 个运行中', subScheduled: '已调度 ', subScheduledTail: ' 个', subSteps: ' 步',
      remoteUnbridged: '远程 SSH 对话（暂未获取远端遥测），展示页面实时状态与本地计时',
      remoteStale: '远程数据连接中断，沿用最近快照',
      cachedNote: '沿用缓存快照', partialNote: '部分数据或子库未就绪',
      remoteFallback: 'SSH · 远程主机', remoteObserved: '已观测 ', remoteTiming: '远程计时中',
    },
  };
  let copy = COPY[language];

  function isApprovalWait(metrics) {
    if (!metrics) return false;
    if (metrics.activity === 'waiting_approval') return true;
    if (readField(metrics, 'activityPhase') === 'waiting_approval') return true;
    return readField(metrics, 'waitingApproval') === true;
  }

  function activityClass(activity, phase) {
    if (activity === 'waiting_approval' || phase === 'waiting_approval') return 'waiting';
    if (activity !== 'streaming' && activity !== 'running') return 'idle';
    if (phase === 'generating' || phase === 'executing') return phase;
    if (activity === 'streaming') return 'generating';
    if (activity === 'running') return 'executing';
    return 'idle';
  }

  const TURN_CLOCK_MS = 250;
  function isTurnLive(metrics) {
    return !!metrics && !['new_chat', 'loading', 'unavailable', 'cached', 'remote_stale'].includes(metrics.availability) &&
      (metrics.activity === 'running' || metrics.activity === 'streaming' || metrics.activity === 'waiting_approval' ||
       isApprovalWait(metrics) || (metrics.activeSubagents || 0) > 0 ||
       (readField(metrics, 'activeModelStepCount') || 0) > 0 || (readField(metrics, 'activeToolStepCount') || 0) > 0);
  }

  let lastMonotonic = 0;
  function monotonicNow() {
    const perf = global.performance;
    const now = perf && typeof perf.now === 'function' ? perf.now() : Date.now();
    lastMonotonic = Math.max(lastMonotonic, now);
    return lastMonotonic;
  }

  function sessionText(m) {
    const tps = formatSpeed(turnSpeed(m), en() ? '/s' : '/秒');
    const sub = Number.isFinite(m.activeSubagents) && m.activeSubagents > 0 ? ' · ' + compactNumber(m.activeSubagents) + (en() ? ' agents' : ' 助手') : '';
    return compactNumber(m.turnCount) + (en() ? ' turns' : ' 轮') + ' · ' + formatDuration(m.currentTurnDurationSec) + ' · ' + tps + sub;
  }

  function tokenText(m) {
    const hit = formatPercent(m.cacheHitRatio, false);
    return compactNumber(m.totalTokens) + ' · ' + (en() ? hit + ' cached' : '缓存 ' + hit);
  }

  function contextText(m) {
    return formatPercent(m.contextFillRatio, m.contextIsApproximate) + (m.modelShortName ? ' · ' + m.modelShortName : '');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  }

  function computeContextProgressColor(ratio, dark = false) {
    const r = Math.min(1, Math.max(0, Number(ratio) || 0));
    const stops = dark ? [[147,197,253], [88,155,255], [37,99,235]] : [[132,186,255], [49,134,255], [20,73,196]];
    const [start, end, t] = r <= .5 ? [stops[0], stops[1], r * 2] : [stops[1], stops[2], (r - .5) * 2];
    return 'rgb(' + start.map((v, i) => Math.round(v + (end[i] - v) * t)).join(', ') + ')';
  }

  function finite(n) {
    if (n == null || n === '' || typeof n === 'boolean') return null;
    const v = Number(n);
    return Number.isFinite(v) && v >= 0 ? v : null;
  }

  function readField(metrics, key) {
    if (!metrics || !key) return undefined;
    if (metrics[key] != null && metrics[key] !== '') return metrics[key];
    const detail = metrics.detail;
    if (detail && detail[key] != null && detail[key] !== '') return detail[key];
    return undefined;
  }

  function formatTok(n) {
    const text = n == null || !Number.isFinite(n) || n < 0 ? '—' : compactBarNumber(n);
    return text === '—' ? '—' : text + ' tok';
  }

  function speedSample(metrics, key) {
    const n = finite(readField(metrics, key));
    return n > 0 ? n : null;
  }

  function turnSpeed(metrics) {
    return speedSample(metrics, 'tokensPerSecond') ?? speedSample(metrics, 'averageTps');
  }

  function formatSpeed(n, unit = ' tok/s') {
    if (n == null) return '—';
    const rate = n < 0.01 ? '<0.01' : n < 1000 ? compactDecimal(n) : compactNumber(n);
    return rate + unit;
  }

  function speedDescription(metrics, latest) {
    const rate = latest ? speedSample(metrics, 'latestTps') : turnSpeed(metrics);
    if (rate == null) return en() ? 'No timed output for this turn.' : '本轮暂无可计时的输出。';
    const source = readField(metrics, 'speedSource');
    if (en()) {
      const scope = latest ? 'Latest measured output' : 'Current turn';
      const basis = source === 'message' ? 'reply text tokens divided by the time spent generating that text'
        : source === 'stream' ? 'streamed tokens divided by streaming time' : 'output tokens per second';
      return scope + ' · ' + basis + '. Excludes tool wait time.';
    }
    const scope = latest ? '最近一次有效输出' : '本轮有效输出';
    const basis = source === 'message' ? '正文 Token 数除以对应的正文输出时长'
      : source === 'stream' ? '流式输出 Token 数除以对应的流式输出时长' : '每秒输出的 Token 数';
    return scope + ' · ' + basis + '，不含工具等待时间。';
  }

  function fullNumber(n) {
    return n == null || !Number.isFinite(n) || n < 0 ? '—' : Math.round(n).toLocaleString('en-US');
  }

  function fullTok(n) {
    const text = compactNumber(n);
    return text === '—' ? text : text + ' tok';
  }

  function formatCost(n, unpricedSteps = 0) {
    if (n == null || !Number.isFinite(Number(n)) || Number(n) < 0) return '—';
    if (unpricedSteps > 0 && Number(n) === 0) return '—';
    const text = compactUsd(Number(n));
    return unpricedSteps > 0 ? '≥ ' + text.replace(/^~\s*/, '') : text;
  }

  function formatLatency(sec) {
    if (sec == null || !Number.isFinite(sec) || sec < 0) return '—';
    return compactRate(sec) + (en() ? 's' : '秒');
  }

  function readSegments(metrics) {
    const raw = readField(metrics, 'contextSegments') || metrics?.detail?.context?.segments || metrics?.detail?.segments;
    if (!raw || typeof raw !== 'object') return null;
    const sys = finite(raw.sys ?? raw.system ?? raw.systemTokens);
    const tool = finite(raw.tool ?? raw.tools ?? raw.toolTokens);
    const msg = finite(raw.msg ?? raw.message ?? raw.messages ?? raw.messageTokens);
    if (sys == null && tool == null && msg == null) return null;
    const parts = { sys: sys || 0, tool: tool || 0, msg: msg || 0 };
    if (parts.sys + parts.tool + parts.msg <= 0) return null;
    return parts;
  }

  function segmentPercents(metrics) {
    const segs = metrics ? readSegments(metrics) : null;
    const limit = metrics ? finite(readField(metrics, 'contextLimitTokens')) : null;
    const used = metrics ? finite(readField(metrics, 'contextUsedTokens')) : null;
    const valid = host !== 'codex' || (limit > 0 && used != null && segs && segs.sys + segs.tool + segs.msg === used);
    if (segs && valid) {
      // Inconsistent/lagging segment packets must not overflow the shared track.
      const denom = Math.max(limit || 0, used ?? (segs.sys + segs.tool + segs.msg), 1);
      const pct = n => Math.max(0, Math.min(100, (n / denom) * 100));
      const sys = pct(segs.sys);
      return { sys, tool: Math.min(100 - sys, pct(segs.tool)), msg: Math.min(100 - sys - Math.min(100 - sys, pct(segs.tool)), pct(segs.msg)), explicit: true, tokens: segs };
    }
    return { sys: 0, tool: 0, msg: 0, explicit: false, tokens: null };
  }

  function roleLabel(metrics) {
    const role = [readField(metrics, 'paneKind'), readField(metrics, 'sessionRole')].join(' ').toLowerCase();
    if (/subagent|sub-agent|child|nested|子智能体/.test(role)) return copy.roleSub;
    return copy.roleMain;
  }

  function normalizeStages(metrics) {
    const raw = readField(metrics, 'modelStages');
    if (Array.isArray(raw)) {
      const stages = raw.filter(stage => stage && typeof stage === 'object');
      if (stages.length) return stages;
    }
    const models = Array.isArray(metrics?.detail?.usedModels) ? metrics.detail.usedModels.filter(Boolean) : [];
    const comps = Number.isFinite(metrics?.compactionCount) ? metrics.compactionCount : 0;
    const ratio = Number.isFinite(metrics?.contextFillRatio) ? metrics.contextFillRatio : null;
    const used = finite(readField(metrics, 'contextUsedTokens'));
    const cap = finite(readField(metrics, 'contextLimitTokens'));
    if (models.length > 1) {
      return models.map((name, index) => {
        const last = index === models.length - 1;
        return {
          modelDisplayName: name, shortLabel: name, isActive: last,
          hasUsageData: last && ratio != null, usedRatio: last ? ratio : 0, compactionCount: last ? comps : 0,
          usedTokens: last ? used : null, capacityTokens: last ? cap : null,
        };
      });
    }
    const name = metrics?.modelShortName || models[0] || '';
    if (comps > 0 && name) {
      return [{
        modelDisplayName: name, shortLabel: name, isActive: true, hasUsageData: ratio != null,
        usedRatio: ratio || 0, compactionCount: comps, usedTokens: used, capacityTokens: cap,
      }];
    }
    return [];
  }

  function shouldShowStages(metrics, stages) {
    if (!stages.length) return false;
    if (stages.length > 1) return true;
    if ((Number(metrics?.compactionCount) || 0) > 0) return true;
    return stages.some(stage => (Number(stage?.compactionCount) || 0) > 0);
  }

  function stageRoleBadge(stage) {
    const role = String(stage?.role || '');
    if (role === 'plan' || role === 'planner') return copy.rolePlan;
    if (role === 'execute' || role === 'executor') return copy.roleExec;
    return '';
  }

  function dedupeStages(stages) {
    const seen = new Set();
    const out = [];
    for (const stage of stages) {
      const key = [stage.role || '', stage.modelId || stage.model || stage.shortLabel || stage.modelDisplayName || ''].join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(stage);
    }
    return out;
  }

  function renderStages(listEl, stages, dark) {
    if (!listEl) return;
    stages = dedupeStages(stages);
    if (!stages.length) { listEl.innerHTML = ''; return; }
    const html = [];
    for (let idx = 0; idx < stages.length; idx++) {
      const stage = stages[idx];
      if (!stage || typeof stage !== 'object') continue;
      const ratioRaw = finite(stage.usedRatio ?? stage.peakRatio);
      const hasData = stage.hasUsageData !== undefined ? stage.hasUsageData === true : ratioRaw != null || finite(stage.usedTokens) != null || finite(stage.turns) != null;
      const pending = !hasData;
      const peakOnly = stage.peakRatio != null && stage.usedRatio == null && stage.usedTokens == null;
      const active = !peakOnly && (stage.isActive !== undefined ? Boolean(stage.isActive) : idx === stages.length - 1);
      const title = String(stage.shortLabel || stage.modelDisplayName || stage.modelId || stage.model || '—');
      const roleText = stageRoleBadge(stage);
      let value = copy.pending;
      let ratio = 0;
      if (!pending) {
        ratio = Math.min(1, Math.max(0, ratioRaw ?? (finite(stage.capacityTokens) ? (finite(stage.usedTokens) || 0) / finite(stage.capacityTokens) : 0)));
        const used = finite(stage.usedTokens);
        const cap = finite(stage.capacityTokens);
        const turns = finite(stage.turns);
        if (used != null || cap != null) {
          const approx = stage.isFallbackCapacity ? '~' : '';
          value = (used == null ? '—' : compactNumber(used)) + ' / ' + approx + (cap ? compactNumber(cap) : '—');
        } else if (ratioRaw != null) {
          value = (peakOnly ? (en() ? 'Peak ' : '峰值 ') : '') + formatPercent(ratioRaw, Boolean(stage.isFallbackCapacity)) +
            (turns != null ? ' · ' + compactNumber(turns) + (en() ? ' turns' : ' 轮') : '');
        } else if (turns != null) {
          value = compactNumber(turns) + (en() ? ' turns' : ' 轮');
        }
      }
      const comps = Math.max(0, Math.floor(Number(stage.compactionCount ?? stage.compactions) || 0));
      const tier = comps >= 3 ? 'danger' : comps === 2 ? 'warn' : comps === 1 ? 'low' : '';
      const comp = tier ? '<span class="hud-stage-compaction is-compaction-' + tier + '" data-compaction-tier="' + tier + '">' + escapeHtml(compactNumber(comps)) + '</span>' : '';
      const role = roleText ? '<span class="hud-role-badge is-role-' + escapeHtml(String(stage.role || '')) + '">' + escapeHtml(roleText) + '</span>' : '';
      const badge = active ? '<span class="hud-stage-badge">' + escapeHtml(copy.active) + '</span>' : '';
      const cls = 'hud-stage-item' + (active ? ' is-active' : '') + (pending ? ' is-pending' : '');
      html.push(
        '<div class="' + cls + '"><div class="hud-stage-head"><span class="hud-stage-name"><span class="hud-stage-dot" aria-hidden="true"></span><span class="hud-stage-label">' +
        escapeHtml(title) + '</span>' + role + badge + comp + '</span><span class="hud-stage-val">' + escapeHtml(value) +
        '</span></div><div class="hud-stage-bar-track"><div class="hud-stage-bar-fill" style="width:' + (pending ? 0 : (ratio * 100).toFixed(2)) +
        '%;background-color:' + computeContextProgressColor(ratio, dark) + '"></div></div></div>'
      );
    }
    listEl.innerHTML = html.join('');
  }

  const SPARKLE = '<svg class="capsule-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.2L9.9 6.1L14.8 8L9.9 9.9L8 14.8L6.1 9.9L1.2 8L6.1 6.1L8 1.2Z" fill="currentColor"/></svg>';
  const SPARKLE_SM = '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true" style="color:var(--hud-accent-blue)"><path d="M8 1.2L9.9 6.1L14.8 8L9.9 9.9L8 14.8L6.1 9.9L1.2 8L6.1 6.1L8 1.2Z" fill="currentColor"/></svg>';
  const BRANCH = '<span class="hud-subagent-tag" hidden><span class="hud-subagent-sep" aria-hidden="true"></span><svg class="hud-subagent-icon" viewBox="0 0 12 12" aria-hidden="true"><circle cx="3" cy="3" r="1.5" fill="currentColor"/><circle cx="9.2" cy="3.8" r="1.35" fill="currentColor"/><circle cx="9.2" cy="8.8" r="1.35" fill="currentColor"/><path d="M4.3 3.2H5.8C6.5 3.2 7 3.7 7 4.4M5.8 3.2V7.6C5.8 8.3 6.3 8.8 7 8.8H7.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="hud-subagent-count"></span></span>';
  const METER = '<svg class="capsule-donut" viewBox="0 0 56 8" preserveAspectRatio="none" aria-hidden="true"><rect x="0.5" y="1.5" width="55" height="5" rx="2.5" fill="var(--hud-progress-track)" stroke="var(--hud-divider)" stroke-width="0.6"/><rect id="hud-meter-sys" x="1" y="2" width="0" height="4" fill="var(--hud-seg-sys-color)"/><rect id="hud-meter-tool" x="1" y="2" width="0" height="4" fill="var(--hud-seg-tool-color)"/><rect id="hud-meter-msg" x="1" y="2" width="0" height="4" fill="var(--hud-seg-msg-color)"/><rect id="hud-meter-fill" class="fill" x="1" y="2" width="0" height="4" rx="2" fill="var(--hud-seg-sys-color)"/></svg>';
  const ARROW = '<div class="hud-popover-arrow" aria-hidden="true"><svg viewBox="0 0 14 6"><path d="M0 0 L7 6 L14 0 Z" fill="var(--hud-popover-bg)" stroke="none"/><path d="M0.5 0 L7 5.5 L13.5 0" fill="none" stroke="var(--hud-popover-border)" stroke-width="1" stroke-linejoin="round"/></svg></div>';

  function pair(rowId, labelId, valId, labelHtml, value, rowAttrs, valAttrs) {
    return '<div class="hud-popover-row"' + (rowId ? ' id="' + rowId + '"' : '') + (rowAttrs || '') + '><span class="hud-popover-label" id="' +
      labelId + '">' + labelHtml + '</span><span class="hud-popover-val is-num" id="' + valId + '"' + (valAttrs || '') + '>' + value + '</span></div>';
  }

  function legendRow(id, label, color) {
    return '<div class="hud-popover-row"><span class="hud-popover-label"><span class="hud-legend-dot" style="background-color:' + color +
      '"></span><span id="lbl-' + id + '">' + label + '</span></span><span class="hud-popover-val is-num" id="val-' + id + '">—</span></div>';
  }

  function hudShellMarkup() {
    const button = (id, label, content) => '<button type="button" class="capsule capsule-' + id + '" data-capsule-id="' + id +
      '" aria-haspopup="dialog" aria-expanded="false" aria-controls="hud-popover-' + id + '" aria-label="' + label + '">' + content + '</button>';
    const sep = '<span class="hud-seg-sep" aria-hidden="true"></span>';
    const sessionCard =
      '<div class="hud-popover-header"><span class="hud-popover-title"><span class="hud-status-dot" aria-hidden="true"></span><span id="pop-session-title">' + copy.session +
      '</span></span><span class="hud-popover-badge" id="pop-session-badge">' + (en() ? '0 turns · 0 steps' : '0 轮 · 0 步') + '</span></div><div class="hud-popover-divider"></div><div class="hud-popover-grid">' +
      pair('', 'lbl-model-dur', 'val-model-dur', copy.modelTime, '—') +
      pair('', 'lbl-tool-dur', 'val-tool-dur', copy.toolTime, '—') +
      pair('', 'lbl-ttft', 'val-ttft', copy.first, '—') +
      pair('', 'lbl-tps', 'val-tps', copy.speed, '—') +
      '</div><div class="hud-popover-divider-dashed" aria-hidden="true"></div><div class="hud-popover-grid">' +
      pair('row-turn-dur', 'lbl-turn-dur', 'val-turn-dur', copy.turn, '—', '', ' data-live="turn"') +
      pair('row-ttft-latest', 'lbl-ttft-latest', 'val-ttft-latest', copy.latestFirst, '—') +
      pair('row-tps-latest', 'lbl-tps-latest', 'val-tps-latest', copy.latestSpeed, '—') +
      pair('row-subagent-status', 'lbl-subagent-status', 'val-subagent-status', copy.agents, '—', ' hidden') +
      '</div><div class="hud-popover-status-note" id="hud-session-status-note" hidden></div>';
    const tokenCard =
      '<div class="hud-popover-header"><span class="hud-popover-title">' + SPARKLE_SM + '<span id="pop-tokens-title">' + copy.usage +
      '</span></span><span class="hud-popover-badge" id="pop-tokens-badge">0 tok</span></div><div class="hud-popover-divider"></div><div class="hud-popover-grid">' +
      pair('', 'lbl-cache-hit', 'val-cache-hit', copy.cache, '—') +
      pair('', 'lbl-uncached-in', 'val-uncached-in', copy.input, '—') +
      pair('', 'lbl-cached-read', 'val-cached-read', copy.cacheRead, '—') +
      pair('row-cache-write', 'lbl-cache-write', 'val-cache-write', copy.cacheWrite, '—', ' hidden') +
      pair('', 'lbl-output-tok', 'val-output-tok', copy.output, '—') +
      pair('row-reasoning-tok', 'lbl-reasoning-tok', 'val-reasoning-tok', copy.reasoning + '<span class="hud-alias">' + copy.reasoningAlias + '</span>', '—', ' hidden') +
      '</div><div class="hud-popover-divider-dashed" aria-hidden="true"></div><div class="hud-popover-grid">' +
      pair('row-est-cost', 'lbl-est-cost', 'val-est-cost', copy.cost, '—') +
      pair('row-cache-saved', 'lbl-cache-saved', 'val-cache-saved', copy.saved, '—') +
      '</div>';
    const contextCard =
      '<div class="hud-popover-header"><span class="hud-popover-title"><span class="hud-popover-title-regular" id="pop-ctx-prefix">' + copy.context +
      '</span><span class="hud-role-badge" id="pop-ctx-role" hidden></span><span class="hud-popover-title-strong" id="pop-ctx-pct">0%</span></span><span class="hud-popover-badge-muted" id="pop-ctx-capacity" aria-label="' +
      copy.capacity + '">— / —</span></div><div class="hud-progress-track" id="pop-ctx-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-label="' +
      copy.fill + '"><div class="hud-progress-seg hud-seg-sys" id="seg-sys" style="width:0%"></div><div class="hud-progress-seg hud-seg-tool" id="seg-tool" style="width:0%"></div><div class="hud-progress-seg hud-seg-msg" id="seg-msg" style="width:0%"></div></div><div class="hud-popover-grid">' +
      legendRow('seg-sys', copy.segSys, 'var(--hud-seg-sys-color)') +
      legendRow('seg-tool', copy.segTool, 'var(--hud-seg-tool-color)') +
      legendRow('seg-msg', copy.segMsg, 'var(--hud-seg-msg-color)') +
      pair('row-ctx-step-cache', 'lbl-ctx-step-cache', 'val-ctx-step-cache', copy.stepCache, '—') +
      '</div><div class="hud-popover-divider-dashed" id="divider-ctx-summary" aria-hidden="true"></div><div class="hud-popover-grid">' +
      pair('row-ctx-peak', 'lbl-ctx-peak', 'val-ctx-peak', copy.peak, '—') +
      pair('row-ctx-compactions', 'lbl-ctx-compactions', 'val-ctx-compactions', copy.compactions, '—') +
      pair('row-ctx-model', 'lbl-ctx-model', 'val-ctx-model', copy.models, '—') +
      '</div><div class="hud-ctx-stages-wrap" id="hud-ctx-stages-wrap" hidden><div class="hud-ctx-stages-divider" aria-hidden="true"></div><div class="hud-ctx-stages-title" id="lbl-ctx-stages">' +
      copy.stages + '</div><div class="hud-ctx-stages-list" id="hud-ctx-stages-list"></div></div>';
    const pop = (id, label, inner) => '<div id="hud-popover-' + id + '" class="hud-popover" data-popover-id="' + id + '" popover="manual" role="dialog" aria-label="' +
      label + '" hidden><div class="hud-popover-inner">' + inner + '</div>' + ARROW + '</div>';
    return '<div class="hud-container" id="hud-toolbar" role="toolbar" aria-label="' + copy.details + '"><div class="hud-dock-surface">' +
      button('session', copy.title, '<span class="hud-status-dot" aria-hidden="true"></span><span class="capsule-text" id="hud-txt-session"><span class="hud-turns"></span><span class="hud-turn-dur"><span class="hud-turn-dot" hidden>· </span><span class="hud-turn-text">' + copy.waiting + '</span></span><span class="hud-speed"></span>' + BRANCH + '</span>') + sep +
      button('tokens', copy.usage, SPARKLE + '<span class="capsule-text" id="hud-txt-tokens"><span class="hud-tok-total">—</span><span class="hud-tok-cache"><span class="hud-cache-dot"> · </span><span class="hud-cache-prefix">' + copy.cachePrefix + '</span><span class="hud-cache-label">' + copy.cacheLabel + '</span><span class="hud-cache-space"> </span><span class="hud-cache-val">—</span></span></span>') + sep +
      button('context', copy.context, '<span class="hud-compaction-badge" id="hud-compaction-badge" hidden></span><span class="hud-ctx-model-tag" id="hud-ctx-model-tag" hidden><span class="hud-ctx-model-full" id="hud-ctx-model-full"></span><span class="hud-ctx-model-short" id="hud-ctx-model-short"></span></span>' + METER + '<span class="capsule-text hud-context-value" id="hud-txt-context">—</span>') +
      '</div></div>' + pop('session', copy.session, sessionCard) + pop('tokens', copy.usage, tokenCard) + pop('context', copy.context, contextCard) + '<span id="hud-theme-probe" class="hud-theme-probe" aria-hidden="true"></span>';
  }

  function matchesExclude(el, exclude) {
    if (!el || !exclude || !exclude.length) return false;
    for (const sel of exclude) {
      try { if (el.closest(sel)) return true; } catch { /* invalid selector */ }
    }
    return false;
  }

  function routeHaystack(loc) {
    const place = loc || (typeof location !== 'undefined' ? location : {});
    const parts = [place.pathname || '', place.hash || '', place.search || ''];
    const initial = searchParam(place.search || '', 'initialRoute');
    if (initial) {
      parts.push(initial);
      try { parts.push(decodeURIComponent(initial)); } catch { /* ignore */ }
    }
    return parts;
  }

  function isSettingsRoute(loc) {
    if (host !== 'codex') return false;
    return routeHaystack(loc).some(part => /(?:^|[/?#=&])settings(?:\/|$|\?|&)/i.test(part));
  }

  function isBlockedRoute() {
    if (isSettingsRoute()) return true;
    if (!selectors.blockedPath) return false;
    try {
      const blocked = new RegExp(selectors.blockedPath, 'i');
      return routeHaystack().some(part => blocked.test('/' + decodeURIComponent(part).replace(/^#?!?\/?/, '')));
    } catch { return true; }
  }

  const ID_RE = /^[\w-]{1,160}$/;
  const ROUTE_ID_RE = /\/(?:c|local|threads|thread|s|forked|multi|battle|composer|agents?|tasks)\/([\w-]+)(?:\/|$|\?|#)/;
  const BLANK_ROUTE_RE = /(?:^|\/)(?:new|_new|blank)(?:\/|$|\?|#)/i;

  function routeConversationId(match) {
    if (!match || !ID_RE.test(match[1])) return '';
    if (/^(?:new|_new|blank)$/i.test(match[1])) return '';
    return match[1];
  }

  function conversationIdFromText(text) {
    if (!text) return '';
    const raw = String(text);
    const direct = routeConversationId(raw.match(ROUTE_ID_RE));
    if (direct) return direct;
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded !== raw) return routeConversationId(decoded.match(ROUTE_ID_RE));
    } catch { /* ignore */ }
    return '';
  }

  function searchParam(search, key) {
    try {
      if (typeof URLSearchParams === 'function') {
        const value = new URLSearchParams(search || '').get(key);
        if (value != null) return value;
      }
    } catch { /* ignore */ }
    const m = String(search || '').match(new RegExp('(?:^|[?&])' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^&]*)'));
    if (!m) return null;
    try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch { return m[1]; }
  }

  function readNamed(el, attribute, pane, ancestorsOnly = false) {
    if (!el || !el.closest || !attribute) return '';
    let named = '';
    try {
      // An unbound nested pane is not evidence for its parent's conversation.
      for (let node = el; node; node = node.parentElement) {
        named = node.getAttribute?.(attribute) || '';
        if (named || node === pane) break;
      }
      if (!named && pane && !ancestorsOnly) {
        for (const node of pane.querySelectorAll('[' + attribute + ']')) {
          if (!inSamePane(node, pane) || node.closest(NESTED_CARD + ', ' + MESSAGE_CONTENT + ', [hidden], [aria-hidden="true"]')) continue;
          const candidate = normalizeThreadId(node.getAttribute(attribute));
          if (!candidate || !isRenderedComposer(node, false)) continue;
          if (named && named !== candidate) return '';
          named = candidate;
        }
      }
    } catch { named = ''; }
    return named;
  }

  function normalizeThreadId(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (host === 'codex') {
      if (/^chatgpt:/i.test(trimmed)) return '';
      const stripped = trimmed.replace(/^local:/i, '');
      return ID_RE.test(stripped) ? stripped : '';
    }
    return ID_RE.test(trimmed) ? trimmed : '';
  }

  function idFromNode(node) {
    if (!node || node.closest?.('[data-gptbox-hud]')) return '';
    const threadKind = node.getAttribute?.('data-app-action-sidebar-thread-kind');
    if (host === 'codex' && threadKind && threadKind !== 'local') return '';
    for (const attr of [
      'data-thread-id',
      'data-conversation-id',
      'data-above-composer-conversation-id',
      'data-app-action-sidebar-thread-id',
      'data-response-update-thread',
      'data-response-annotation-conversation',
      'data-id',
    ]) {
      const value = normalizeThreadId(node.getAttribute?.(attr) || '');
      if (value) return value;
    }
    const href = node.getAttribute?.('href') || node.getAttribute?.('data-href') || '';
    return conversationIdFromText(href);
  }

  function activeSidebarConversationId() {
    if (host !== 'codex' || typeof document === 'undefined' || !document.querySelectorAll) return '';
    const spec = (selectors.conversationId && selectors.conversationId.active) ||
      'a[aria-current="page"], a[aria-selected="true"], [aria-selected="true"][data-thread-id], [aria-selected="true"][data-conversation-id]';
    for (const part of splitSelectorList(spec)) {
      let nodes;
      try { nodes = document.querySelectorAll(part); } catch { continue; }
      for (const node of nodes) {
        if (node.closest?.('[hidden], [aria-hidden="true"], ' + NESTED_CARD + ', ' + NESTED_SUBPANE + ', ' + MESSAGE_CONTENT) || !isRenderedComposer(node, false)) continue;
        const id = idFromNode(node);
        if (id) return id;
      }
    }
    return '';
  }

  function conversationIdFromLocation(place) {
    const fromPath = conversationIdFromText(place.hash ? place.hash.slice(1) : '') || conversationIdFromText(place.pathname || '');
    if (fromPath) return fromPath;
    const initial = searchParam(place.search || '', 'initialRoute');
    const fromInitial = conversationIdFromText(initial || '');
    if (fromInitial) return fromInitial;
    const direct = searchParam(place.search || '', 'conversationId') || searchParam(place.search || '', 'threadId');
    if (direct && ID_RE.test(direct)) return direct;
    return conversationIdFromText(place.search || '') || conversationIdFromText(place.hash || '') || conversationIdFromText(place.pathname || '');
  }

  const NESTED_SUBPANE = '[data-testid="subagent-tab-conversation"], [data-testid="side-question-tab-conversation"], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-content"], [data-media-drop-scope="subpane"]';
  const SUBAGENT_CARD = '[data-testid*="subagent-card"], [data-testid="browser-subagent-row"], [aria-label^="Open Subagent:" i], [aria-label^="打开子智能体"], [aria-label^="打开子代理"]';
  const NESTED_CARD = SUBAGENT_CARD + ', [data-testid="running-items-card"], [data-testid="tool-call"], [data-testid="tool-invocation"]';
  const LOCAL_PANE_SCOPE = [selectors.pane?.nested, NESTED_SUBPANE, '[data-pane-id]', '[data-split-root="true"] > *'].filter(Boolean).join(', ');
  const PANE_SCOPE = [LOCAL_PANE_SCOPE, selectors.pane?.main, '[data-testid="conversation-view"]', 'main', '[role="main"]'].filter(Boolean).join(', ');
  const MESSAGE_CONTENT = 'article, [data-message-author-role], [data-message-id], [data-testid="conversation-turn"], .rendered-markdown, pre, code';
  const VOICE_RE = /voice|dictat|microphone|audio-record|speech|record-audio|语音|录音|听写|麦克风/i;

  function isNestedSubpane(el) {
    try { return !!el?.closest?.(NESTED_SUBPANE); } catch { return false; }
  }

  // Some Work layouts place independent composers under an unmarked main.
  // Stop at the last ancestor that still belongs to this editor alone.
  function separatePane(el, composers) {
    if (host !== 'codex' || !el?.closest || composers.length < 2) return null;
    const pane = el.closest(PANE_SCOPE);
    const peers = composers.filter(other => other !== el && other.closest(PANE_SCOPE) === pane);
    if (!peers.length) return null;
    let own = el;
    while (own.parentElement && own !== pane && !peers.some(peer => own.parentElement.contains(peer))) own = own.parentElement;
    return own;
  }

  function inSamePane(node, pane) {
    return (!pane || pane.contains(node)) && node.closest(PANE_SCOPE) === (pane?.closest(PANE_SCOPE) || null);
  }

  function allowUrlFallback(el, composers) {
    if (isNestedSubpane(el)) return false;
    if (typeof document === 'undefined' || !document.querySelectorAll) return true;
    if (host === 'codex' && (composers || findComposers(document, selectors)).filter(isWorkspaceMainInput).length > 1) return false;
    let views = 0;
    let panes = 0;
    try { views = document.querySelectorAll('[data-testid="conversation-view"]').length; } catch { views = 0; }
    try { panes = document.querySelectorAll('[data-pane-id]').length; } catch { panes = 0; }
    return views <= 1 && panes <= 1;
  }

  function isWorkspaceMainInput(el) {
    if (!el || isNestedSubpane(el)) return false;
    try {
      if (el.closest('[role="dialog"], [aria-modal="true"], [data-floating-composer], [data-testid="floating-composer"]')) return false;
    } catch { return false; }
    return true;
  }

  function isNewOrBlankSurface(loc, el, allowGlobal, pane) {
    const place = loc || (typeof location !== 'undefined' ? location : {});
    for (const part of routeHaystack(place)) {
      const text = String(part || '').replace(/^#?!?/, '');
      if ((!el || allowGlobal) && BLANK_ROUTE_RE.test(text.startsWith('/') ? text : '/' + text)) return true;
    }
    if (typeof document === 'undefined' || !document.querySelectorAll) return false;
    let nodes = [];
    try {
      nodes = (pane || document).querySelectorAll('h1, h2, h3, [role="heading"], [data-testid*="empty"], [data-empty-state]');
    } catch { return false; }
    for (const node of nodes) {
      if (node.closest?.('[data-gptbox-hud], [hidden], [aria-hidden="true"], ' + MESSAGE_CONTENT + ', ' + NESTED_CARD)) continue;
      if (pane && !inSamePane(node, pane)) continue;
      if (!isRenderedComposer(node, false)) continue;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (/^(?:new chat|新对话|今天想聊点什么[？?]?|What can I help with[？?]?|Where should we pick up[？?]?|you're viewing a blank page|您正在浏览空白页)$/i.test(text)) return true;
    }
    const lists = (pane || document).querySelectorAll('[data-testid="conversation-turn-list"]');
    const ownLists = [...lists].filter(list => (!pane || inSamePane(list.parentElement, pane)) &&
      !list.closest('[hidden], [aria-hidden="true"], ' + NESTED_CARD) && isRenderedComposer(list, false));
    if (ownLists.length && ownLists.every(list => !list.children.length && !list.textContent.trim())
      && !conversationIdFromLocation({ pathname: place.pathname || '', hash: place.hash || '', search: '' })) return true;
    return false;
  }

  function aboveComposerId(el, pane) {
    if (!el || typeof el.closest !== 'function') return '';
    const read = node => normalizeThreadId(node?.getAttribute?.('data-above-composer-conversation-id') || '');
    try {
      for (let node = el; node; node = node.parentElement) {
        const id = read(node);
        if (id) return id;
        if (node === pane) break;
      }
      const root = el.closest('[data-codex-composer-root]');
      if (!root || root === pane || (pane && !pane.contains(root))) return '';
      for (let sib = root.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.matches('[data-codex-composer-root]')) break;
        for (const node of [sib, ...sib.querySelectorAll('[data-above-composer-conversation-id]')]) {
          const id = read(node);
          if (!id || !inSamePane(node, pane) || node.closest(NESTED_CARD + ', ' + MESSAGE_CONTENT + ', [hidden], [aria-hidden="true"]')) continue;
          if (isRenderedComposer(node, false)) return id;
        }
      }
    } catch { /* ignore */ }
    return '';
  }

  function extractConversationId(el, loc, composers, separate) {
    if (!composers && host === 'codex' && typeof document !== 'undefined') {
      composers = findComposers(document, selectors);
      separate = separatePane(el, composers);
    }
    const pane = separate || el?.closest?.(PANE_SCOPE);
    const allowGlobal = allowUrlFallback(el, composers);
    // Empty-page evidence wins over stale composer attributes and sidebar rows.
    if (host === 'codex' && isNewOrBlankSurface(loc, el, allowGlobal, pane)) return '';
    const attribute = (selectors.pane && selectors.pane.slotAttr) || (host === 'codex' ? 'data-thread-id' : 'data-cascade-id');
    const named = normalizeThreadId(readNamed(el, attribute, pane, host === 'codex'));
    if (named) return named;
    const place = loc || (typeof location !== 'undefined' ? location : {});
    if (host === 'codex') {
      const extras = Array.isArray(selectors.conversationId?.attributes)
        ? selectors.conversationId.attributes
        : ['data-thread-id', 'data-conversation-id', 'data-response-update-thread', 'data-response-annotation-conversation'];
      const local = extras.filter(extra => extra && extra !== attribute && extra !== 'data-above-composer-conversation-id');
      for (const extra of local) {
        const alt = normalizeThreadId(readNamed(el, extra, pane, true));
        if (alt) return alt;
      }
      // ChatGPT.app 26.1201 puts the id on the sibling above the composer root.
      // Never scan the whole document: another pane's portal must not bind this input.
      const aboveId = aboveComposerId(el, pane);
      if (aboveId) return aboveId;
      for (const key of [attribute, ...local]) {
        const alt = normalizeThreadId(readNamed(el, key, pane));
        if (alt) return alt;
      }
    }
    if (host !== 'codex' && isNewOrBlankSurface(place, el, allowGlobal, pane)) return '';
    // The workspace main input trusts the active local tab over a stale shell URL.
    if (host === 'codex' && isWorkspaceMainInput(el) && allowGlobal) {
      const side = activeSidebarConversationId();
      if (side) return side;
    }
    // Split panes and nested subagent / side-question panes must not inherit the shell URL.
    if (!allowGlobal) return '';
    return conversationIdFromLocation(place);
  }

  function looksLikeComposer(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.closest('[role="dialog"], [aria-modal="true"], [data-testid="settings"], [data-testid="canvas"], [data-testid="canvas-editor"], [data-testid="canvas-document"], [data-canvas-editor], [data-canvas-document], .canvas-editor')) return false;
      if (el.matches('#prompt-textarea, textarea[data-id="root"], [data-composer-input], [data-testid="composer-input"], [data-codex-composer], [data-codex-composer] *, main [data-lexical-editor="true"][role="textbox"]')) return true;
      if (el.closest('[data-codex-composer], [data-composer-input], [data-testid="composer"]')) return true;
      if (el.classList?.contains('ProseMirror') || el.closest('.ProseMirror')) {
        if (el.closest('form') && !el.closest('[data-codex-composer], [data-testid="composer"], main, [role="main"]')) return false;
        return true;
      }
      const form = el.closest('form');
      if (form && el.closest('main, [role="main"]') && form.querySelector('textarea, [contenteditable="true"], .ProseMirror')) return true;
    } catch { /* selector drift */ }
    return false;
  }

  const paneIds = new WeakMap();
  let nextPane = 0;
  function paneSlotId(el, separate, names) {
    const paneSelector = PANE_SCOPE;
    const attribute = selectors.pane?.slotAttr;
    const surface = surfaceSelector();
    // `[data-composer-input]` can sit on the editor itself; a slot must key on the
    // enclosing composer so attribute churn (thread ids) never re-keys the dock.
    const surfaceFrom = isEditableInterior(el) && el.parentElement ? el.parentElement : el;
    const localPane = el.closest(LOCAL_PANE_SCOPE);
    const main = el.closest(selectors.pane?.main || 'main');
    const separateSurface = main && findComposers(main, selectors).length > 1
      ? (el.closest('[data-codex-composer-root], [data-codex-composer], form') || composerSurface(el)) : null;
    const pane = separate || localPane || separateSurface || (paneSelector && el.closest(paneSelector)) || (attribute && el.closest('[' + attribute + ']')) ||
      (surface && surfaceFrom.closest(surface)) || el.closest('form') || el;
    const named = pane.getAttribute('data-pane-id');
    if (named && names.get(named) === 1) return named;
    // Repeated pane labels are not identities. Keep one stable slot per element.
    if (!paneIds.has(pane) || names.has(paneIds.get(pane))) {
      let fresh;
      do { fresh = 'pane-' + (++nextPane); } while (names.has(fresh));
      paneIds.set(pane, fresh);
    }
    return paneIds.get(pane);
  }

  function layoutRect(el) {
    try { return el?.getBoundingClientRect?.() || null; } catch { return null; }
  }

  function hasArea(r) { return !!r && r.width > 0 && r.height > 0; }

  // A renderer that never lays out (jsdom, detached documents) reports 0x0 for
  // every node; only trust geometry once something on the page has real size.
  function layoutAvailable(candidates) {
    if (candidates.some(el => hasArea(layoutRect(el)))) return true;
    return typeof document !== 'undefined' && hasArea(layoutRect(document.documentElement));
  }

  // GravityBox hud-dom-probe parity: ChatGPT.app keeps background tabs mounted
  // with live ProseMirror editors that are 0x0 or display:none/visibility:hidden.
  function isRenderedComposer(el, geometry) {
    if (geometry && !hasArea(layoutRect(el))) return false;
    for (let node = el, depth = 0; node && node.nodeType === 1 && depth < 32; node = node.parentElement, depth++) {
      if (node.style?.display === 'none' || node.style?.visibility === 'hidden') return false;
      let cs;
      try { cs = getComputedStyle(node); } catch { break; }
      if (cs?.display === 'none' || cs?.visibility === 'hidden' || cs?.visibility === 'collapse') return false;
    }
    return true;
  }

  function findComposers(root, sel) {
    const inputSel = (sel.composer && sel.composer.inputBox) || 'textarea, [contenteditable="true"]';
    const found = [];
    try {
      root.querySelectorAll(inputSel).forEach(el => {
        if (el.closest('[hidden], [aria-hidden="true"], [data-gptbox-hud]')) return;
        if (matchesExclude(el, sel.exclude)) return;
        if (el.closest('[role="dialog"]') && host === 'codex') return;
        if (host === 'codex' && !looksLikeComposer(el)) return;
        if (host === 'codex' && !isCodexWorkEditor(el)) return;
        found.push(el);
      });
    } catch { /* selector drift */ }
    const geometry = layoutAvailable(found);
    const visible = found.filter(el => isRenderedComposer(el, geometry));
    // `[data-composer-input]` wrappers and their inner editor both match the
    // input selector; keep the innermost editor so one composer yields one slot.
    return visible.filter(el => !visible.some(other => other !== el && el.contains(other)));
  }

  const clampUnit = n => Math.max(0, Math.min(1, n));
  const linearToSrgb = n => 255 * (n <= .0031308 ? 12.92 * n : 1.055 * Math.pow(n, 1 / 2.4) - .055);
  const srgbToLinear = n => (n /= 255) <= .04045 ? n / 12.92 : Math.pow((n + .055) / 1.055, 2.4);
  function colorNumber(token, scale = 1) {
    if (token === 'none') return 0;
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?%?$/i.test(token || '')) return NaN;
    return token.endsWith('%') ? Number(token.slice(0, -1)) * scale / 100 : Number(token);
  }
  function hueDegrees(token) {
    const match = String(token).match(/^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|grad|rad|turn)?$/);
    return token === 'none' ? 0 : match ? Number(match[1]) * ({ deg: 1, grad: .9, rad: 180 / Math.PI, turn: 360 }[match[2] || 'deg']) : NaN;
  }
  function parseCssColor(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
    const hex = value.match(/^#([a-f0-9]{3,4}|[a-f0-9]{6}|[a-f0-9]{8})$/);
    if (hex) {
      const h = hex[1].length < 5 ? [...hex[1]].map(c => c + c).join('') : hex[1];
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 };
    }
    const fn = value.match(/^(rgb|rgba|hsl|hsla|oklab|oklch|color)\(([^()]+)\)$/);
    if (!fn) return null;
    const parts = fn[2].trim().split('/');
    if (parts.length > 2) return null;
    const channels = parts[0].trim().split(/[\s,]+/);
    const space = fn[1] === 'color' ? channels.shift() : '';
    const alpha = parts.length === 2 ? colorNumber(parts[1].trim()) : channels.length === 4 && /^(rgb|rgba|hsl|hsla)$/.test(fn[1]) ? colorNumber(channels.pop()) : 1;
    if (channels.length !== 3 || !Number.isFinite(alpha)) return null;
    let rgb;
    if (/^rgba?$/.test(fn[1])) rgb = channels.map(c => colorNumber(c, 255));
    else if (/^hsla?$/.test(fn[1])) {
      const h = ((hueDegrees(channels[0]) % 360) + 360) % 360 / 60;
      const sat = clampUnit(colorNumber(channels[1], 1)), light = clampUnit(colorNumber(channels[2], 1));
      const c = (1 - Math.abs(2 * light - 1)) * sat, x = c * (1 - Math.abs(h % 2 - 1)), m = light - c / 2;
      if (![h, sat, light].every(Number.isFinite)) return null;
      rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h)].map(v => (v + m) * 255);
    } else if (fn[1] === 'color') {
      if (!['srgb', 'srgb-linear'].includes(space)) return null;
      rgb = channels.map(c => colorNumber(c)).map(v => space === 'srgb' ? v * 255 : linearToSrgb(clampUnit(v)));
    } else {
      const L = clampUnit(colorNumber(channels[0]));
      let a = colorNumber(channels[1], .4), b = colorNumber(channels[2], .4);
      if (fn[1] === 'oklch') {
        const angle = hueDegrees(channels[2]) * Math.PI / 180, chroma = Math.max(0, a);
        a = chroma * Math.cos(angle); b = chroma * Math.sin(angle);
      }
      const l = Math.pow(L + .3963377774 * a + .2158037573 * b, 3);
      const m = Math.pow(L - .1055613458 * a - .0638541728 * b, 3);
      const ss = Math.pow(L - .0894841775 * a - 1.291485548 * b, 3);
      rgb = [4.0767416621 * l - 3.3077115913 * m + .2309699292 * ss,
        -1.2684380046 * l + 2.6097574011 * m - .3413193965 * ss,
        -.0041960863 * l - .7034186147 * m + 1.707614701 * ss].map(v => linearToSrgb(clampUnit(v)));
    }
    if (!rgb.every(Number.isFinite)) return null;
    const [r, g, b] = rgb.map(v => Math.max(0, Math.min(255, v)));
    return { r, g, b, a: clampUnit(alpha) };
  }
  const luminance = c => .2126 * srgbToLinear(c.r) + .7152 * srgbToLinear(c.g) + .0722 * srgbToLinear(c.b);
  const perceived = c => (.2126 * c.r + .7152 * c.g + .0722 * c.b) / 255;
  function composite(fg, bg) {
    return { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 };
  }
  function contrastRatio(fg, bg) {
    const a = luminance(composite(fg, bg)), b = luminance(bg);
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  }
  function hostColor(anchor, names) {
    for (let node = anchor; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      for (const name of names) {
        const raw = style.getPropertyValue(name).trim();
        // Older host themes store HSL channels rather than a complete function.
        const color = parseCssColor(raw) || (/^[\d.+-]+(?:deg)?\s+[\d.]+%\s+[\d.]+%(?:\s*\/.*)?$/.test(raw) ? parseCssColor('hsl(' + raw + ')') : null);
        if (color) return color;
      }
    }
    return null;
  }
  function isDarkBackground(anchor) {
    for (const node of [document.body, document.documentElement]) {
      const label = [node?.className, node?.getAttribute('data-theme'), node?.getAttribute('data-color-mode')].join(' ');
      if (/(?:^|[\s-])dark(?:$|[\s-])/i.test(label)) return true;
      if (/(?:^|[\s-])light(?:$|[\s-])/i.test(label)) return false;
    }
    for (const node of [document.body, document.documentElement]) {
      if (!node) continue;
      const cs = getComputedStyle(node);
      if (cs.colorScheme === 'dark' || cs.colorScheme === 'light') return cs.colorScheme === 'dark';
    }
    for (let node = anchor || document.body; node; node = node.parentElement) {
      const bg = parseCssColor(getComputedStyle(node).backgroundColor);
      if (bg && bg.a > .05) return perceived(bg) < 128 / 255;
    }
    const bg = hostColor(anchor || document.documentElement, ['--background', '--card']);
    if (bg && bg.a >= .98) return perceived(bg) < 128 / 255;
    return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;
  }
  function applyTheme(root, anchor) {
    const dark = isDarkBackground(anchor);
    if (root.getAttribute('data-theme') !== (dark ? 'dark' : 'light')) root.setAttribute('data-theme', dark ? 'dark' : 'light');
    const raw = name => {
      for (let node = anchor || document.documentElement; node; node = node.parentElement) {
        const value = getComputedStyle(node).getPropertyValue(name).trim();
        if (value) return value;
      }
      return '';
    };
    const rawBg = raw('--background'), rawCard = raw('--onyx-raised') || raw('--card');
    const probe = root.shadowRoot?.querySelector('#hud-theme-probe');
    const cs = probe && root.isConnected ? getComputedStyle(probe) : null;
    let card = cs ? parseCssColor(cs.backgroundColor) : null;
    const probeBg = cs && parseCssColor(cs.borderTopColor);
    const bg = probeBg?.a > 0 ? probeBg : parseCssColor(rawBg);
    if (!card || card.a <= 0) {
      const raised = parseCssColor(rawCard), background = parseCssColor(rawBg);
      card = dark ? raised : background && raised && background.a >= .98 && raised.a >= .98
        ? { r: background.r * .9 + raised.r * .1, g: background.g * .9 + raised.g * .1, b: background.b * .9 + raised.b * .1, a: 1 }
        : background || raised;
    }
    const primary = (cs && parseCssColor(cs.color)?.a > 0 ? parseCssColor(cs.color) : null) || parseCssColor(raw('--foreground'));
    const fallback = dark ? { r: 244, g: 244, b: 246, a: 1 } : { r: 10, g: 10, b: 12, a: 1 };
    const secondary = parseCssColor(raw('--secondary-foreground') || raw('--muted-foreground'));
    const supportsMix = !global.CSS?.supports || global.CSS.supports('color', 'color-mix(in srgb, #ffffff 50%, #000000)');
    const native = supportsMix && (dark ? !!rawCard : !!(rawBg || rawCard)) && card && card.a >= .98 &&
      (perceived(card) < 128 / 255) === dark &&
      (dark || (!rawBg && !bg) || (bg && bg.a >= .98 && perceived(bg) >= 128 / 255)) &&
      (!raw('--foreground') || (primary && primary.a >= .7)) && contrastRatio(primary || fallback, card) >= 4 &&
      (!secondary || secondary.a <= 0 || contrastRatio(secondary, card) >= 2.8);
    if (native) { if (root.getAttribute('data-theme-sync') !== 'native') root.setAttribute('data-theme-sync', 'native'); }
    else root.removeAttribute('data-theme-sync');
    return dark;
  }

  function viewportRect(win = global) {
    const v = win.visualViewport;
    const left = v?.offsetLeft || 0, top = v?.offsetTop || 0;
    const width = v?.width || win.innerWidth || 1024, height = v?.height || win.innerHeight || 768;
    return { left, top, width, height, right: left + width, bottom: top + height };
  }

  const dockAnchors = new WeakMap();
  function resolveVisibleHorizontalBounds(anchor, win = global) {
    const viewport = viewportRect(win);
    let left = viewport.left, right = viewport.right, light = anchor;
    for (let n = 0; n < 10 && light?.getRootNode?.().host; n++) light = light.getRootNode().host;
    light = dockAnchors.get(light) || light;
    const clamp = (el, padding) => {
      const r = el?.getBoundingClientRect?.();
      if (!r || r.width <= 0) return;
      const cs = padding ? win.getComputedStyle?.(el) : null;
      const pl = parseFloat(cs?.paddingLeft) || 0, pr = parseFloat(cs?.paddingRight) || 0;
      left = Math.max(left, r.left + pl); right = Math.min(right, r.right - pr);
    };
    const panes = [selectors.pane?.main, selectors.pane?.nested, '[data-pane-id]', '[data-testid="conversation-view"]', '[data-media-drop-scope="subpane"]', '[data-testid="subagent-tab-content"]', '[data-testid="side-question-tab-content"]'].filter(Boolean).join(', ');
    for (let node = light; node; node = node.parentElement) {
      if (node.matches?.(panes)) clamp(node, false);
      if (node.matches?.('[data-testid="overview-panel-host"]')) clamp(node, true);
      if (node.parentElement?.matches?.('[data-split-root="true"]')) {
        clamp(node, false);
        const mine = node.getBoundingClientRect();
        for (let sib = node.nextElementSibling; sib; sib = sib.nextElementSibling) {
          const r = sib.getBoundingClientRect(), cs = win.getComputedStyle?.(sib);
          if (cs?.display === 'none' || cs?.visibility === 'hidden') continue;
          if (r.width > 0 && r.height > 40 && r.left >= mine.left + 80 && r.top < mine.bottom && r.bottom > mine.top) right = Math.min(right, r.left);
        }
      }
    }
    return { left, right: Math.max(left, right), viewportWidth: viewport.width };
  }

  function computeUpwardPopoverPosition(capsule, width, height = 190, margin = 12, gap = 8, radius = 12) {
    const r = capsule.getBoundingClientRect(), v = viewportRect();
    const bounds = resolveVisibleHorizontalBounds(capsule);
    const span = Math.max(0, bounds.right - bounds.left);
    const pad = span < 180 ? Math.max(4, Math.min(margin, Math.floor(Math.max(0, span - 120) / 2))) : margin;
    const effectiveWidth = Math.max(0, Math.min(width, span - 2 * pad));
    const visibleLeft = Math.max(r.left, bounds.left), visibleRight = Math.min(r.right, bounds.right);
    const center = visibleRight > visibleLeft ? (visibleLeft + visibleRight) / 2 : Math.max(bounds.left, Math.min(r.left + r.width / 2, bounds.right));
    const left = Math.max(bounds.left + pad, Math.min(center - effectiveWidth / 2, bounds.right - pad - effectiveWidth));
    const vpad = Math.min(margin, Math.max(4, Math.floor(v.height * .04)));
    const above = Math.max(0, r.top - gap - v.top - vpad), below = Math.max(0, v.bottom - r.bottom - gap - vpad);
    const direction = above < height && below > above ? 'down' : 'up';
    const minArrow = Math.min(radius + 7, effectiveWidth / 2);
    const arrowPixelOffset = Math.max(minArrow, Math.min(center - left, effectiveWidth - minArrow));
    return { left, top: r.bottom + gap, bottom: (global.innerHeight || v.bottom) - r.top + gap,
      width: effectiveWidth, maxHeight: direction === 'down' ? below : above, direction, arrowPixelOffset };
  }

  function applyPopoverGeometry(popover, arrow, pos) {
    popover.style.width = pos.width + 'px';
    popover.style.maxHeight = pos.maxHeight + 'px';
    popover.style.setProperty('--hud-popover-max-height', pos.maxHeight + 'px');
    popover.style.left = pos.left + 'px';
    popover.classList.toggle('is-downward', pos.direction === 'down');
    popover.classList.toggle('is-narrow', pos.width <= 230);
    popover.style.top = pos.direction === 'down' ? pos.top + 'px' : 'auto';
    popover.style.bottom = pos.direction === 'up' ? pos.bottom + 'px' : 'auto';
    // Native top-layer popovers ignore transformed ancestors. This also calibrates
    // the non-Popover fallback used by older Electron renderers.
    const transform = popover.style.transform, transition = popover.style.transition;
    popover.style.transform = 'none'; popover.style.transition = 'none';
    const actual = popover.getBoundingClientRect();
    if (actual.width > 0 && actual.height > 0) {
      const dx = actual.left - pos.left;
      const dy = pos.direction === 'down' ? actual.top - pos.top : actual.bottom - ((global.innerHeight || 768) - pos.bottom);
      popover.style.left = (pos.left - dx) + 'px';
      if (pos.direction === 'down') popover.style.top = (pos.top - dy) + 'px';
      else popover.style.bottom = (pos.bottom + dy) + 'px';
    }
    popover.style.transform = transform; popover.style.transition = transition;
    const border = parseFloat(global.getComputedStyle?.(popover).borderLeftWidth) || 0;
    arrow.style.left = (pos.arrowPixelOffset - border) + 'px';
  }

  function composerBoundary(node) {
    return !node || node === document.body || node === document.documentElement || node.matches?.('main, [role="main"]');
  }

  function isEditableInterior(node) {
    try {
      return !!node?.matches?.('textarea, input, [contenteditable], [contenteditable="true"], .ProseMirror, [data-lexical-editor="true"]');
    } catch { return false; }
  }

  function isLayoutBoundary(node) {
    try {
      return !!node?.matches?.('[data-testid="conversation-turn-list"], [data-testid="conversation-view"], [data-testid="agent-panel"], [data-media-drop-scope], [data-testid="subagent-tab-content"], [data-testid="side-question-tab-content"]');
    } catch { return false; }
  }

  const selectorLists = new Map();
  function splitSelectorList(list) {
    if (selectorLists.has(list)) return selectorLists.get(list);
    const out = [];
    let depth = 0, quote = '', start = 0;
    for (let i = 0; i < list.length; i++) {
      const ch = list[i];
      if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) { out.push(list.slice(start, i).trim()); start = i + 1; }
    }
    out.push(list.slice(start).trim());
    const parts = out.filter(Boolean);
    selectorLists.set(list, parts);
    return parts;
  }

  function outermostMatch(input, selector) {
    let match = null;
    for (let node = input; node && !composerBoundary(node); node = node.parentElement) {
      try { if (node.matches(selector)) match = node; } catch { /* selector drift */ }
    }
    return match;
  }

  function composerSurface(input) {
    const selector = surfaceSelector();
    let declared = null;
    if (selector && host === 'codex') {
      // ChatGPT.app nests several matching wrappers (ComposerLayoutBody/Footer,
      // [data-composer-input], legacy forms); the manifest lists them in
      // priority order, so the first selector with a match wins.
      for (const part of splitSelectorList(selector)) {
        declared = outermostMatch(input, part);
        if (declared) break;
      }
    } else if (selector) {
      declared = outermostMatch(input, selector);
    }
    if (declared) return declared;
    // Nearest non-editable block wrapper below main — never the textarea itself.
    for (let node = input.parentElement; node && !composerBoundary(node); node = node.parentElement) {
      if (isEditableInterior(node)) continue;
      const display = getComputedStyle(node).display;
      if (/block|flex|grid|flow-root/.test(display) || node.tagName === 'FORM' || node.tagName === 'SECTION') return node;
    }
    for (let node = input.parentElement; node && !composerBoundary(node); node = node.parentElement) {
      if (!isEditableInterior(node)) return node;
    }
    return input.parentElement && !composerBoundary(input.parentElement) ? input.parentElement : input;
  }

  // GravityBox mounts the HUD host *outside* every clipping wrapper of the
  // composer. Climb out of overflow auto/hidden/scroll/clip containers and
  // display:contents shells (anywhere up to the pane boundary), plus directly
  // enclosing row-flex wrappers so the dock is a full-width centered row.
  // A container much taller than the composer holds the conversation itself;
  // escaping it would detach the dock from the input, so stop there.
  const ESCAPE_HEIGHT_SLACK = 240;
  function escapeClippingAncestors(start, hud) {
    let hostNode = start;
    const base = layoutRect(start);
    const baseHeight = hasArea(base) ? base.height : 0;
    for (let parent = start.parentElement, depth = 0; parent && depth < 16 && !composerBoundary(parent) && !isLayoutBoundary(parent);
      parent = parent.parentElement, depth++) {
      if (baseHeight) {
        const r = layoutRect(parent);
        const own = hud && parent.contains(hud) ? (layoutRect(hud)?.height || 0) + 8 : 0;
        if (hasArea(r) && r.height - own > baseHeight + ESCAPE_HEIGHT_SLACK) break;
      }
      let style;
      try { style = getComputedStyle(parent); } catch { break; }
      const display = style.display || '';
      const overflow = [style.overflow, style.overflowX, style.overflowY].join(' ');
      const clips = /hidden|clip|auto|scroll/.test(overflow);
      const row = parent === hostNode.parentElement && display.includes('flex') && (!style.flexDirection || /^row/.test(style.flexDirection));
      if (clips || display === 'contents' || row) hostNode = parent;
    }
    return hostNode;
  }

  class HudInstance {
    constructor(slotId, hostEl) {
      this.slotId = slotId;
      this.bindingId = bindingEpoch + '-' + (++nextBinding);
      this.hostEl = hostEl;
      this.cursor = null;
      this.open = null;
      this.pinned = null;
      this.disposed = false;
      this.root = document.createElement('div');
      this.root.setAttribute('data-gptbox-hud', slotId);
      this.shadow = this.root.attachShadow({ mode: 'open' });
      this.shadow.innerHTML = '<style>' + CSS + '</style>' + hudShellMarkup();
      this.buttons = {}; this.popovers = {};
      this.dot = this.shadow.querySelector('.hud-status-dot');
      this.tokensEl = this.shadow.querySelector('.hud-tok-total');
      this.fillEl = this.shadow.querySelector('.fill');
      for (const id of ['session', 'tokens', 'context']) {
        const buttonEl = this.buttons[id] = this.shadow.querySelector('[data-capsule-id="' + id + '"]');
        const popover = this.popovers[id] = this.shadow.querySelector('#hud-popover-' + id);
        for (const type of ['pointerdown', 'mousedown']) buttonEl.addEventListener(type, e => { inputMode = 'pointer'; e.preventDefault(); });
        buttonEl.addEventListener('click', e => {
          e.preventDefault(); e.stopPropagation();
          if (this.pinned === id) this.close();
          else { this.pinned = id; this.showCap(id); }
        });
        buttonEl.addEventListener('mouseenter', () => {
          clearTimeout(this.closeTimer); clearTimeout(this.hoverTimer);
          if (this.pinned) return;
          this.hoverTimer = setTimeout(() => { if (!this.pinned) this.showCap(id); }, 90);
        });
        buttonEl.addEventListener('mouseleave', () => this.scheduleClose());
        buttonEl.addEventListener('focus', () => {
          if (inputMode === 'keyboard') { this.pinned = null; this.showCap(id); }
        });
        popover.addEventListener('mouseenter', () => clearTimeout(this.closeTimer));
        popover.addEventListener('mouseleave', () => this.scheduleClose());
        popover.querySelector('.hud-popover-inner').addEventListener('scroll', () => this.syncScrollFade(popover), { passive: true });
      }
      this.setSkeleton(true);
      this.shadow.addEventListener('focusout', e => {
        if (e.relatedTarget && !this.shadow.contains(e.relatedTarget)) this.close();
        else if (!e.relatedTarget && inputMode === 'keyboard') this.scheduleClose();
      });
      this.dark = applyTheme(this.root, hostEl);
      if (typeof ResizeObserver === 'function') {
        this.resizeObserver = new ResizeObserver(() => onViewport());
        this.resizeObserver.observe(this.root);
      }
    }
    setSkeleton(on) {
      for (const id of ['session', 'tokens', 'context']) this.buttons[id].classList.toggle('is-skeleton', on);
    }
    mount(anchor) {
      this.targetComposer = anchor;
      let hostNode = anchor;
      if (isEditableInterior(hostNode) && hostNode.parentElement && !composerBoundary(hostNode.parentElement)) {
        hostNode = hostNode.parentElement;
      }
      hostNode = escapeClippingAncestors(hostNode, this.spacer || this.root);
      if (isEditableInterior(hostNode) && hostNode.parentElement && !composerBoundary(hostNode.parentElement)) {
        hostNode = hostNode.parentElement;
      }
      // Bottom composers may sit inside a masked/stacked footer. Reserve space
      // in the original flow but paint above the footer, within the same pane.
      const rect = host === 'codex' && layoutRect(this.hostEl);
      // Leave centred and in-thread editors in normal document flow.
      const bottomGap = global.innerHeight - rect?.bottom;
      const bottomDock = hasArea(rect) && bottomGap >= 0 && bottomGap <= 128;
      if (bottomDock && document.body) {
        if (!this.spacer) {
          this.spacer = document.createElement('div');
          this.spacer.setAttribute('data-gptbox-hud-spacer', '');
          this.spacer.setAttribute('aria-hidden', 'true');
          this.spacer.style.cssText = 'width:100%;height:32px;flex:none;pointer-events:none;visibility:hidden';
          this.resizeObserver?.observe(this.spacer);
          this.root.setAttribute('data-docked', '');
        }
        if (hostNode.nextSibling !== this.spacer) hostNode.insertAdjacentElement('afterend', this.spacer);
        if (this.root.parentNode !== document.body) document.body.append(this.root);
        dockAnchors.set(this.root, anchor);
      } else {
        if (this.spacer) {
          this.resizeObserver?.unobserve(this.spacer);
          this.spacer.remove();
          this.spacer = null;
          dockAnchors.delete(this.root);
          this.root.removeAttribute('data-docked');
          for (const prop of ['top', 'left', 'width', 'visibility']) this.root.style.removeProperty(prop);
        }
        if (hostNode.nextSibling !== this.root) hostNode.insertAdjacentElement('afterend', this.root);
      }
      this.dark = applyTheme(this.root, anchor);
      this.syncVerticalCentering();
    }
  syncHorizontalBounds(targetComposer = this.targetComposer) {
    if (!targetComposer) return 0;
    const composerRect =
      typeof targetComposer.getBoundingClientRect === 'function'
        ? targetComposer.getBoundingClientRect()
        : null;
    const rawWidth = composerRect?.width ?? targetComposer.clientWidth ?? 0;
    const boundsFn = resolveVisibleHorizontalBounds;
    if (!this.root || !composerRect || !(rawWidth > 0) || typeof boundsFn !== 'function') {
      return rawWidth;
    }
    const bounds = boundsFn(targetComposer);
    const visibleLeft = Math.max(composerRect.left, bounds.left);
    const visibleRight = Math.min(composerRect.right, bounds.right);
    const obstructedRight = composerRect.right - visibleRight > 1;
    const obstructedLeft = visibleLeft - composerRect.left > 1;
    if (visibleRight > visibleLeft && (obstructedRight || obstructedLeft)) {
      const clampedWidth = Math.max(0, Math.floor(visibleRight - visibleLeft));
      this.root.style.maxWidth = `${clampedWidth}px`;
      // One left-origin translation, including when both edges are obstructed.
      // Centering the reduced box as well would apply a second horizontal offset.
      this.root.style.alignSelf = 'flex-start';
      this.root.style.marginLeft = obstructedLeft ? `${Math.max(0, Math.round(visibleLeft - (this.root.parentElement?.getBoundingClientRect().left ?? composerRect.left)))}px` : '0px';
      return clampedWidth;
    }
    if (this.root.style.maxWidth !== '100%') this.root.style.maxWidth = '100%';
    if (this.root.style.alignSelf) this.root.style.alignSelf = '';
    if (this.root.style.marginLeft && this.root.style.marginLeft !== '0px') this.root.style.marginLeft = '0px';
    return rawWidth;
  }

  syncVerticalCentering() {
    if (!this.root || !this.targetComposer) return;
    if (this.spacer) {
      const slot = layoutRect(this.spacer);
      const bounds = resolveVisibleHorizontalBounds(this.targetComposer);
      const left = Math.max(slot.left, bounds.left);
      const right = Math.min(slot.right, bounds.right);
      const top = slot.top + (slot.height - 24) / 2;
      const visible = hasArea(slot) && right > left && top >= 0 && top + 24 <= global.innerHeight &&
        this.hostEl.isConnected && !this.hostEl.closest('[hidden], [aria-hidden="true"], [inert]');
      Object.assign(this.root.style, { top: top + 'px', left: left + 'px', width: Math.max(0, right - left) + 'px',
        visibility: visible ? 'visible' : 'hidden', margin: '0', translate: 'none', maxWidth: '100%' });
      if (!visible && this.open) this.close();
      return;
    }
    // Own only our box. Never rewrite the host application's ancestor padding.
    this.root.style.marginTop = '4px';
    this.root.style.marginBottom = '4px';
    this.syncHorizontalBounds(this.targetComposer);
    const win = typeof window !== 'undefined' ? window : globalThis.window;
    if (typeof this.root.getBoundingClientRect !== 'function') return;
    const composer = this.targetComposer.getBoundingClientRect?.();
    const rect = this.root.getBoundingClientRect();
    const vh = Number(win?.innerHeight) || 0;
    // Align the normal bottom-docked composer; centred welcome-page composers
    // keep their natural layout instead of being moved towards the viewport edge.
    if (composer && vh && composer.top > vh / 2 && rect.height > 0) {
      const topGap = rect.top - composer.bottom;
      const bottomGap = vh - rect.bottom;
      if (bottomGap >= 0 && bottomGap < 48) {
        const previous = parseFloat(this.root.style.getPropertyValue?.('--hud-offset') || '0') || 0;
        const offset = Math.max(-8, Math.min(8, previous + (bottomGap - topGap) / 2));
        if (Math.abs(offset) >= 0.5) {
          this.root.style.setProperty?.('--hud-offset', `${offset}px`);
          this.root.style.translate = `0 var(--hud-offset, 0px)`;
          return;
        }
      }
    }
    this.root.style.setProperty?.('--hud-offset', '0px');
    this.root.style.translate = 'none';
  }

    scheduleClose() {
      clearTimeout(this.hoverTimer);
      clearTimeout(this.closeTimer);
      this.closeTimer = setTimeout(() => {
        const active = this.shadow.activeElement;
        // A pointer click can leave focus behind indefinitely; only keyboard
        // focus should keep a hover card alive after the pointer leaves.
        const keyboardFocus = inputMode === 'keyboard' && active && (active.matches?.('.capsule') || active.closest?.('.hud-popover'));
        if (!this.pinned && !keyboardFocus) this.close();
      }, 150);
    }
    syncScrollFade(popover) {
      const inner = popover.querySelector('.hud-popover-inner');
      popover.classList.toggle('is-scrollable', inner.clientHeight > 0 && inner.scrollHeight > inner.clientHeight + 1);
      popover.classList.toggle('is-scrolled-bottom', inner.scrollTop + inner.clientHeight >= inner.scrollHeight - 1);
    }
    positionCard() {
      if (!this.open || this.disposed || document.hidden) return;
      const popover = this.popovers[this.open], button = this.buttons[this.open];
      const inner = popover.querySelector('.hud-popover-inner');
      const width = { session: 296, tokens: 296, context: 344 }[this.open];
      // Wrapping depends on the final pane-clamped width, so measure only after
      // applying it; otherwise a narrow card can choose the wrong direction.
      const horizontal = computeUpwardPopoverPosition(button, width, 0);
      popover.style.width = horizontal.width + 'px';
      const height = inner.scrollHeight ? inner.scrollHeight + 2 : 240;
      applyPopoverGeometry(popover, popover.querySelector('.hud-popover-arrow'), computeUpwardPopoverPosition(button, width, height));
      this.syncScrollFade(popover);
    }
    hideCap(id) {
      const popover = this.popovers[id];
      try { if (popover.matches(':popover-open')) popover.hidePopover(); } catch { /* older Electron */ }
      popover.hidden = true;
      popover.classList.remove('is-visible');
      this.buttons[id].classList.remove('is-active');
      this.buttons[id].setAttribute('aria-expanded', 'false');
    }
    close() {
      clearTimeout(this.hoverTimer);
      clearTimeout(this.closeTimer);
      this.open = null; this.pinned = null;
      for (const id of Object.keys(this.popovers)) this.hideCap(id);
    }
    showCap(id) {
      if (this.disposed || document.hidden || !this.popovers[id]) return;
      clearTimeout(this.closeTimer); clearTimeout(this.hoverTimer);
      for (const key of Object.keys(this.popovers)) if (key !== id) this.hideCap(key);
      for (const instance of instances.values()) if (instance !== this) instance.close();
      this.open = id;
      const popover = this.popovers[id];
      popover.hidden = false;
      try {
        if (typeof popover.showPopover === 'function' && !popover.matches(':popover-open')) popover.showPopover();
      } catch { /* detached or older document: fixed-position fallback */ }
      popover.classList.add('is-visible');
      this.buttons[id].classList.add('is-active');
      this.buttons[id].setAttribute('aria-expanded', 'true');
      this.positionCard();
    }
    tickTokens(metrics) {
      const total = metrics.totalTokens;
      if (!Number.isFinite(total) || total < 0) { this.stopTicker(); this.shownTokens = null; return null; }
      this.targetTokens = total;
      const running = metrics.activity === 'running' || metrics.activity === 'streaming';
      if (this.shownTokens == null || !running || total <= this.shownTokens || document.hidden || global.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        this.shownTokens = total; this.stopTicker(); return total;
      }
      if (!this.tickTimer && typeof requestAnimationFrame === 'function') {
        const step = () => {
          this.tickTimer = 0;
          if (this.disposed || document.hidden) return;
          const next = this.shownTokens + Math.max(1, (this.targetTokens - this.shownTokens) * .18);
          this.shownTokens = Math.min(next, this.targetTokens);
          this.tokensEl.textContent = formatTok(this.shownTokens);
          if (this.shownTokens < this.targetTokens) this.tickTimer = requestAnimationFrame(step);
        };
        this.tickTimer = requestAnimationFrame(step);
      }
      return this.shownTokens;
    }
    stopTicker() {
      if (this.tickTimer) cancelAnimationFrame(this.tickTimer);
      this.tickTimer = 0;
    }
    domIsStreaming(metrics = this.metrics) {
      const explicit = readField(metrics, 'domIsStreaming');
      if (typeof explicit === 'boolean') return explicit;
      return probePaneActivity(this.activityRoot(), metrics).isStreaming;
    }
    activityRoot() {
      return this.separatePane || this.hostEl?.closest?.(PANE_SCOPE) || composerSurface(this.hostEl);
    }
    clockSeconds(clock, now = monotonicNow()) {
      return clock ? Math.max(clock.shown, clock.base + Math.max(0, now - clock.at) / 1000 * clock.rate) : null;
    }
    floorTurn(turns, backend, aborted, hasSubagent) {
      const base = Number.isFinite(backend) && backend >= 0 ? backend : 0;
      const hw = this.turnHighWaterMark;
      if (!hw || turns == null) return base;
      const migrated = hw.turns === 0 && turns === 1 && base < hw.seconds;
      const same = hw.turns === turns || migrated;
      if (!same) return base;
      if (migrated) hw.turns = 1;
      if ((aborted && base <= hw.seconds) || hasSubagent || base + 1e-6 < hw.seconds) return Math.max(base, hw.seconds);
      return Math.max(base, hw.seconds);
    }
    noteHighWater(turns, seconds, hasSubagent) {
      if (turns == null || !Number.isFinite(seconds) || seconds < 0) return;
      const hw = this.turnHighWaterMark;
      if (!hw || turns > hw.turns) { this.turnHighWaterMark = { turns, seconds, hasSubagent: !!hasSubagent }; return; }
      if (turns < hw.turns) return;
      this.turnHighWaterMark = { turns, seconds: Math.max(hw.seconds, seconds), hasSubagent: hw.hasSubagent || !!hasSubagent };
    }
    syncClock(key, backend, rate, turns, now) {
      if (!Number.isFinite(backend) || backend < 0) { this[key] = null; return; }
      let clock = this[key];
      if (!clock || clock.turns !== turns) {
        clock = this[key] = { base: backend, at: now, rate, turns, shown: Math.round(backend) };
      } else {
        const elapsed = this.clockSeconds(clock, now);
        if (clock.rate !== rate || backend > elapsed + .5) {
          clock.base = Math.max(elapsed, backend); clock.at = now;
        }
        clock.rate = rate;
      }
      clock.shown = Math.max(clock.shown, Math.round(this.clockSeconds(clock, now)));
      if (clock.lastTick == null) clock.lastTick = clock.shown;
    }
    freezeActiveClocksForPendingIdle() {
      const now = monotonicNow();
      if (!this.turnClock && !this.modelClock && !this.toolClock) return;
      this.frozenClockSnapshot = {
        turns: this.turnClock?.turns ?? this.metrics?.turnCount ?? 0,
        turnSeconds: this.clockSeconds(this.turnClock, now) ?? 0,
        modelSeconds: this.clockSeconds(this.modelClock, now),
        toolSeconds: this.clockSeconds(this.toolClock, now),
      };
      this.noteHighWater(this.frozenClockSnapshot.turns, this.frozenClockSnapshot.turnSeconds,
        (this.metrics?.activeSubagents || 0) > 0);
      this.resetTurnClock();
    }
    settleIdle(metrics) {
      this.freezeActiveClocksForPendingIdle();
      const turns = finite(metrics.turnCount) ?? 0, steps = finite(readField(metrics, 'stepCount')) ?? 0;
      const raw = finite(metrics.currentTurnDurationSec) ?? 0;
      const aborted = readField(metrics, 'turnAborted') === true;
      const missingEnd = readField(metrics, 'turnAbortedMissingEnd') === true;
      const hw = this.turnHighWaterMark;
      const matches = hw && (hw.turns === turns || (hw.turns === 0 && turns === 1 && raw < hw.seconds));
      const subGap = matches && hw.hasSubagent && turns === 0 && readField(metrics, 'hasSubagentInTurn') !== true && (readField(metrics, 'subagentCount') || 0) <= 1;
      const cancelled = matches && aborted && (raw <= 0 || missingEnd);
      const prev = this.settledIdleTurnState;
      const same = prev && prev.turns === turns && steps <= prev.steps;
      const resolvedAbort = same && prev.hadAbortedZeroFallback && aborted && !missingEnd && raw > 0;
      const floorSec = resolvedAbort ? raw : Math.max(raw, same ? prev.floorSec : 0, subGap || cancelled ? hw.seconds : 0);
      this.settledIdleTurnState = { turns, steps, floorSec, hasSubagent: !!subGap, hadAbortedZeroFallback: !!cancelled };
      this.turnHighWaterMark = subGap || cancelled ? { turns, seconds: floorSec, hasSubagent: !!subGap } : null;
      this.frozenClockSnapshot = null;
      this.streamResumeAtMs = null;
    }
    updateTurnClock(metrics, authoritative = false) {
      const frozen = ['new_chat', 'loading', 'unavailable', 'cached', 'remote_stale'].includes(metrics.availability);
      if (frozen) { this.resetTurnClock(); this.frozenClockSnapshot = null; return; }
      if (isApprovalWait(metrics)) {
        this.freezeActiveClocksForPendingIdle();
        if (!this.frozenClockSnapshot || this.frozenClockSnapshot.turns !== metrics.turnCount) {
          this.frozenClockSnapshot = {
            turns: metrics.turnCount,
            turnSeconds: finite(metrics.currentTurnDurationSec) ?? 0,
            modelSeconds: finite(readField(metrics, 'modelDurationSec')),
            toolSeconds: finite(readField(metrics, 'toolDurationSec')),
          };
        }
        this.lastDomStreaming = false;
        return;
      }
      const now = monotonicNow();
      const turns = finite(metrics.turnCount) ?? 0;
      const hasSubagent = (finite(metrics.activeSubagents) || 0) > 0 || readField(metrics, 'isSubagentRunning') === true;
      const dom = authoritative ? this.domIsStreaming(metrics) : probePaneActivity(this.activityRoot(), metrics).isStreaming;
      const modelSteps = finite(readField(metrics, 'activeModelStepCount'));
      const toolSteps = finite(readField(metrics, 'activeToolStepCount'));
      const domStopped = !authoritative && this.lastDomStreaming === true && !dom && !hasSubagent && !(modelSteps > 0) && !(toolSteps > 0);
      if (domStopped) this.freezeActiveClocksForPendingIdle();
      this.lastDomStreaming = dom;
      const foreground = dom || roleLabel(metrics) === copy.roleSub;
      const working = isTurnLive(metrics) || dom;
      if (!working) {
        if (authoritative) this.settleIdle(metrics);
        else this.freezeActiveClocksForPendingIdle();
        return;
      }
      // A DOM stop must freeze immediately while the last database packet still says running.
      if (!authoritative && !dom && this.frozenClockSnapshot && !hasSubagent) return;
      const steps = finite(readField(metrics, 'stepCount')) ?? 0;
      const settled = this.settledIdleTurnState;
      const awaiting = !!(dom && !hasSubagent && settled && settled.turns === turns && steps <= settled.steps && !(modelSteps > 0) && !(toolSteps > 0));
      if (this.streamResumeAtMs == null) this.streamResumeAtMs = now;
      const raw = finite(metrics.currentTurnDurationSec) ?? 0;
      const backend = awaiting ? Math.max(0, now - this.streamResumeAtMs) / 1000 : raw;
      const snapshot = this.frozenClockSnapshot;
      let turnBase = awaiting ? backend : this.floorTurn(turns, backend, readField(metrics, 'turnAborted') === true, hasSubagent);
      if (!awaiting && snapshot && (snapshot.turns === turns || snapshot.turns === 0 && turns === 1)) turnBase = Math.max(turnBase, snapshot.turnSeconds);
      if (this.turnClock && turns > this.turnClock.turns) {
        const live = this.clockSeconds(this.turnClock, now);
        if ((this.turnClock.turns === 0 && turns === 1 && backend < live) || (this.turnClock.awaitingNewTurnFlush && backend <= live + 1.5)) {
          this.turnClock.turns = turns;
          this.turnHighWaterMark = { turns, seconds: live, hasSubagent };
          turnBase = Math.max(turnBase, live);
        }
      }
      const phase = readField(metrics, 'activityPhase') || activityClass(metrics.activity);
      const modelBase = metrics.modelTimingKnown === false ? null : finite(readField(metrics, 'modelDurationSec'));
      const toolBase = finite(readField(metrics, 'toolDurationSec'));
      const modelInFlight = finite(readField(metrics, 'inFlightModelDurationSeconds')) || 0;
      const toolInFlight = finite(readField(metrics, 'inFlightToolDurationSeconds')) || 0;
      let modelRate = modelSteps > 0 ? 1 : 0, toolRate = toolSteps > 0 ? 1 : 0;
      const optimistic = foreground && !hasSubagent && (awaiting || readField(metrics, 'awaitingFirstTurnStep') === true || (!modelBase && !toolBase) || modelSteps == null && toolSteps == null);
      if (!modelRate && !toolRate && optimistic) { if (phase === 'executing') toolRate = 1; else modelRate = 1; }
      this.syncClock('turnClock', turnBase, 1, turns, now);
      if (this.turnClock) this.turnClock.awaitingNewTurnFlush = awaiting;
      // These are session totals: do not reset their anchors when the turn counter advances.
      this.syncClock('modelClock', modelBase == null ? null : Math.max(modelBase + modelInFlight, !awaiting ? snapshot?.modelSeconds || 0 : 0), modelRate, 0, now);
      this.syncClock('toolClock', toolBase == null ? null : Math.max(toolBase + toolInFlight, !awaiting ? snapshot?.toolSeconds || 0 : 0), toolRate, 0, now);
      this.frozenClockSnapshot = null;
      if (this.turnClock && !awaiting) this.noteHighWater(turns, this.clockSeconds(this.turnClock, now), hasSubagent);
      this.startTurnClock();
    }
    liveTurnSeconds(now = monotonicNow()) { return this.clockSeconds(this.turnClock, now); }
    withLiveTurn(metrics) {
      if (!metrics || ['new_chat', 'loading', 'unavailable', 'cached', 'remote_stale'].includes(metrics.availability)) return metrics;
      const detail = { ...metrics.detail };
      const snapshot = this.frozenClockSnapshot;
      if (this.modelClock || snapshot?.modelSeconds != null) detail.modelDurationSec = this.modelClock ? this.clockSeconds(this.modelClock) : snapshot.modelSeconds;
      if (this.toolClock || snapshot?.toolSeconds != null) detail.toolDurationSec = this.toolClock ? this.clockSeconds(this.toolClock) : snapshot.toolSeconds;
      const settled = this.settledIdleTurnState;
      const same = settled && settled.turns === metrics.turnCount && (finite(readField(metrics, 'stepCount')) || 0) <= settled.steps;
      const seconds = this.turnClock ? this.liveTurnSeconds() : snapshot?.turnSeconds ?? (same ? settled.floorSec : metrics.currentTurnDurationSec);
      const modelDelta = Math.max(0, (detail.modelDurationSec || 0) - (metrics.detail?.modelDurationSec || 0) - (readField(metrics, 'inFlightModelDurationSeconds') || 0));
      const toolDelta = Math.max(0, (detail.toolDurationSec || 0) - (metrics.detail?.toolDurationSec || 0) - (readField(metrics, 'inFlightToolDurationSeconds') || 0));
      return { ...metrics, currentTurnDurationSec: seconds, detail,
        currentTurnModelDurationSeconds: finite(readField(metrics, 'currentTurnModelDurationSeconds')) == null ? null : readField(metrics, 'currentTurnModelDurationSeconds') + modelDelta,
        currentTurnToolDurationSeconds: finite(readField(metrics, 'currentTurnToolDurationSeconds')) == null ? null : readField(metrics, 'currentTurnToolDurationSeconds') + toolDelta };
    }
    startTurnClock() {
      if (this.turnClockTimer || this.disposed || ![this.turnClock, this.modelClock, this.toolClock].some(Boolean) || document.hidden) return;
      this.turnClockTimer = setInterval(() => this.tickTurnClock(), TURN_CLOCK_MS);
    }
    stopTurnClock() {
      if (this.turnClockTimer) clearInterval(this.turnClockTimer);
      this.turnClockTimer = 0;
    }
    resetTurnClock() { this.stopTurnClock(); this.turnClock = this.modelClock = this.toolClock = null; }
    tickTurnClock() {
      if (this.disposed || (!isTurnLive(this.metrics) && !this.lastDomStreaming)) { this.resetTurnClock(); return false; }
      if (document.hidden) { this.stopTurnClock(); return false; }
      if (!this.root.isConnected) return false;
      const now = monotonicNow();
      let changed = false;
      for (const [key, selector] of [['turnClock', null], ['modelClock', '#val-model-dur'], ['toolClock', '#val-tool-dur']]) {
        const clock = this[key];
        if (!clock) continue;
        const live = this.clockSeconds(clock, now), second = Math.round(live);
        if (second <= clock.lastTick) continue;
        clock.lastTick = second; clock.shown = second; changed = true;
        if (selector) this.text(selector, formatDuration(live));
        else this.renderTurnDuration(live);
        if (key === 'turnClock' && !clock.awaitingNewTurnFlush) this.noteHighWater(clock.turns, live, (finite(this.metrics?.activeSubagents) || 0) > 0);
      }
      if (changed) this.updateExactSummaries(this.withLiveTurn(this.metrics));
      return changed;
    }
    renderTurnDuration(seconds) {
      const text = formatDuration(seconds);
      this.text('.hud-turn-text', formatCompactTurn(seconds));
      this.text('[data-live="turn"]', text);
      if (this.metrics) { this.buttons.session.setAttribute('aria-label', copy.title + ': ' + sessionText({ ...this.metrics, currentTurnDurationSec: seconds })); this.updateExactSummaries(this.withLiveTurn(this.metrics)); }
    }
    text(sel, value) {
      const el = this.shadow.querySelector(sel);
      const next = value == null ? '—' : String(value);
      if (el && el.textContent !== next) el.textContent = next;
      return el;
    }
    showRow(id, on) {
      const el = this.shadow.querySelector('#' + id);
      if (el) el.hidden = !on;
    }
    paintActivity(metrics) {
      const pane = readField(metrics, 'paneKind') || paneKindOf(this.activityRoot());
      const subpaneActive = (pane === 'subagent' || pane === 'btw' || roleLabel(metrics) === copy.roleSub) &&
        ((readField(metrics, 'activeModelStepCount') || 0) > 0 || (readField(metrics, 'activeToolStepCount') || 0) > 0 || isTurnLive(metrics));
      const frozen = ['cached', 'remote_stale', 'new_chat', 'loading', 'unavailable'].includes(metrics.availability);
      const domPhase = probePaneActivity(this.activityRoot(), metrics);
      const foregroundStreaming = domPhase.isStreaming || this.domIsStreaming(metrics);
      const waiting = !frozen && (isApprovalWait(metrics) || metrics.waitingForAgent === true);
      const cls = waiting ? 'waiting' : frozen || (!foregroundStreaming && !subpaneActive) ? 'idle' : domPhase.isStreaming ? domPhase.activityPhase :
        (readField(metrics, 'activeToolStepCount') > 0 && subpaneActive ? 'executing' : activityClass(metrics.activity, readField(metrics, 'activityPhase')));
      for (const dot of this.shadow.querySelectorAll('.hud-status-dot')) {
        dot.className = 'hud-status-dot' + (cls === 'idle' ? '' : ' ' + cls);
      }
      const exec = cls === 'executing';
      const stream = cls === 'generating';
      for (const el of [this.buttons.session, this.popovers.session]) {
        el.classList.toggle('is-executing', exec);
        el.classList.toggle('is-streaming', stream);
        el.classList.toggle('is-generating', stream);
        el.classList.toggle('is-waiting', cls === 'waiting');
      }
    }
    syncSubagentTag(metrics) {
      const active = finite(metrics.activeSubagents) || 0;
      const tag = this.shadow.querySelector('.hud-subagent-tag');
      if (!tag) return;
      const sep = tag.querySelector('.hud-subagent-sep');
      const count = tag.querySelector('.hud-subagent-count');
      if (active > 0) {
        tag.hidden = false;
        tag.setAttribute('data-subagent-active', 'true');
        tag.setAttribute('data-subagent-count', String(Math.round(active)));
        if (sep) sep.textContent = ' · ';
        if (count) count.textContent = compactNumber(active);
      } else {
        tag.hidden = true;
        tag.removeAttribute('data-subagent-active');
        tag.removeAttribute('data-subagent-count');
        if (sep) sep.textContent = '';
        if (count) count.textContent = '';
      }
    }
    setModelTag(name) {
      const text = String(name || '').trim();
      const full = this.shadow.querySelector('#hud-ctx-model-full');
      const short = this.shadow.querySelector('#hud-ctx-model-short');
      if (full) full.textContent = text;
      if (short) short.textContent = text ? (text.length <= 4 ? text : text.slice(0, 2)) : '';
      const tag = this.shadow.querySelector('.hud-ctx-model-tag');
      if (tag) tag.hidden = !text;
      this.buttons.context.classList.toggle('has-model-tag', !!text);
    }
    setCompaction(count) {
      const n = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
      const tier = n >= 3 ? 'danger' : n === 2 ? 'warn' : 'low';
      const badge = this.shadow.querySelector('.hud-compaction-badge');
      badge.hidden = n < 1;
      badge.textContent = compactNumber(n);
      badge.className = 'hud-compaction-badge is-compaction-' + tier;
      badge.setAttribute('aria-label', copy.compactions + ': ' + n);
      this.buttons.context.classList.toggle('has-compaction', n >= 1);
      return n;
    }
    paintNewChat() {
      for (const dot of this.shadow.querySelectorAll('.hud-status-dot')) dot.className = 'hud-status-dot';
      this.buttons.session.classList.remove('is-executing', 'is-streaming', 'is-generating', 'is-waiting');
      this.popovers.session.classList.remove('is-executing', 'is-streaming', 'is-generating', 'is-waiting');
      this.text('.hud-turns', '');
      const turnDot = this.shadow.querySelector('.hud-turn-dot');
      if (turnDot) turnDot.hidden = true;
      this.text('.hud-turn-text', copy.newChat);
      this.text('.hud-speed', '');
      for (const el of this.shadow.querySelectorAll('#val-tps, #val-tps-latest')) {
        el.removeAttribute('title');
        el.removeAttribute('aria-description');
      }
      this.text('[data-live="turn"]', '—');
      this.text('.hud-tok-total', '—');
      this.text('.hud-cache-val', '—');
      this.text('#hud-txt-context', '—');
      this.text('#pop-ctx-prefix', copy.context);
      this.text('#lbl-ctx-peak', copy.peak);
      this.text('#lbl-ctx-compactions', copy.compactions);
      this.text('#lbl-ctx-stages', copy.stages);
      this.showRow('row-ctx-model', true);
      this.setModelTag('');
      this.syncSubagentTag({ activeSubagents: 0 });
      const badge = this.shadow.querySelector('.hud-compaction-badge');
      if (badge) {
        badge.hidden = true;
        badge.removeAttribute('aria-label');
        badge.textContent = '';
        badge.className = 'hud-compaction-badge is-compaction-low';
      }
      this.buttons.context.classList.remove('has-compaction', 'has-model-tag');
      for (const id of ['val-model-dur', 'val-tool-dur', 'val-ttft', 'val-tps', 'val-ttft-latest', 'val-tps-latest', 'val-subagent-status', 'val-cache-hit', 'val-uncached-in', 'val-cached-read', 'val-cache-write', 'val-output-tok', 'val-reasoning-tok', 'val-est-cost', 'val-cache-saved', 'val-seg-sys', 'val-seg-tool', 'val-seg-msg', 'val-ctx-step-cache', 'val-ctx-peak', 'val-ctx-compactions', 'val-ctx-model']) {
        this.text('#' + id, '—');
      }
      this.text('#pop-session-badge', en() ? '— turns · — steps' : '— 轮 · — 步');
      this.text('#pop-tokens-badge', '—');
      this.text('#pop-ctx-pct', '—');
      this.text('#pop-ctx-capacity', '— / —');
      this.showRow('row-subagent-status', false);
      this.showRow('row-cache-write', false);
      this.showRow('row-reasoning-tok', false);
      this.turnHighWaterMark = null;
      const role = this.shadow.querySelector('#pop-ctx-role');
      if (role) { role.hidden = true; role.textContent = ''; }
      const note = this.shadow.querySelector('#hud-session-status-note');
      if (note) { note.hidden = true; note.textContent = ''; }
      const wrap = this.shadow.querySelector('#hud-ctx-stages-wrap');
      if (wrap) wrap.hidden = true;
      const list = this.shadow.querySelector('#hud-ctx-stages-list');
      if (list) list.innerHTML = '';
      for (const id of ['hud-meter-sys', 'hud-meter-tool', 'hud-meter-msg']) {
        const el = this.shadow.querySelector('#' + id);
        if (el) el.setAttribute('width', '0');
      }
      if (this.fillEl) this.fillEl.setAttribute('width', '0');
      for (const sel of ['#seg-sys', '#seg-tool', '#seg-msg']) {
        const el = this.shadow.querySelector(sel);
        if (el) el.style.width = '0%';
      }
      const track = this.shadow.querySelector('#pop-ctx-track');
      if (track) {
        track.removeAttribute('aria-valuenow');
        track.style.backgroundImage = '';
      }
      this.buttons.session.setAttribute('aria-label', copy.title + ': ' + copy.newChat);
      this.buttons.tokens.setAttribute('aria-label', copy.usage + ': —');
      this.buttons.context.setAttribute('aria-label', copy.context + ': —');
      this.shadow.querySelector('.hud-container').setAttribute('data-availability', 'new_chat');
      for (const popover of Object.values(this.popovers)) popover.removeAttribute('data-exact-summary');
      this.setSkeleton(false);
    }
    paint(metrics) {
      const view = metrics || {};
      const detail = view.detail || {};
      const tokens = detail.tokens || {};
      const cacheKnown = view.cacheBreakdownKnown !== false;
      this.paintActivity(view);
      const remote = view.availability === 'remote_unbridged';
      const observed = finite(view.currentTurnDurationSec);
      const turnDot = this.shadow.querySelector('.hud-turn-dot');
      if (turnDot) turnDot.hidden = false;
      if (remote) {
        const hostLabel = String(readField(view, 'remoteHostLabel') || '').trim();
        this.text('.hud-turns', hostLabel ? 'SSH · ' + hostLabel : copy.remoteFallback);
        this.text('.hud-turn-text', observed != null && observed > 0 ? copy.remoteObserved + formatDuration(observed) : copy.remoteTiming);
        this.text('[data-live="turn"]', observed != null && observed > 0 ? formatDuration(observed) : copy.remoteTiming);
      } else {
        this.text('.hud-turns', compactNumber(view.turnCount) + (en() ? ' turns' : ' 轮'));
        const dur = formatDuration(view.currentTurnDurationSec);
        this.text('.hud-turn-text', formatCompactTurn(view.currentTurnDurationSec));
        this.text('[data-live="turn"]', dur);
      }
      const speed = formatSpeed(turnSpeed(view));
      this.text('.hud-speed', remote ? '' : ' · ' + speed);
      this.text('.hud-tok-total', formatTok(this.tickTokens(view)));
      this.text('.hud-cache-val', formatPercent(view.cacheHitRatio, false));
      this.text('#pop-tokens-badge', fullTok(view.totalTokens));
      this.syncSubagentTag(view);
      const cached = view.availability === 'cached' || view.availability === 'remote_stale';
      this.text('#hud-txt-context', (cached ? (en() ? 'Cached ' : '缓存 ') : '') + formatPercent(view.contextFillRatio, view.contextIsApproximate));
      const stages = normalizeStages(view);
      const contextStage = stages.find(stage => stage.isActive);
      const count = this.setCompaction(view.activeModelCompactionCount ?? contextStage?.compactionCount ?? view.compactionCount);
      const steps = finite(readField(view, 'stepCount') ?? detail.steps);
      const turns = finite(view.turnCount);
      this.text('#pop-session-badge', (turns == null ? '—' : compactNumber(turns)) + (en() ? ' turns · ' : ' 轮 · ') + (steps == null ? '—' : compactNumber(steps)) + (en() ? ' steps' : ' 步'));
      this.text('#val-model-dur', formatDuration(view.modelTimingKnown === false ? null : detail.modelDurationSec));
      this.text('#val-tool-dur', formatDuration(detail.toolDurationSec));
      this.text('#val-ttft', formatLatency(detail.ttftSec));
      this.text('#val-tps', speed);
      this.text('#val-ttft-latest', formatLatency(finite(readField(view, 'latestTtftSec'))));
      this.text('#val-tps-latest', formatSpeed(speedSample(view, 'latestTps')));
      for (const id of ['val-tps', 'val-tps-latest']) {
        const el = this.shadow.querySelector('#' + id);
        const description = speedDescription(view, id === 'val-tps-latest');
        el.setAttribute('aria-description', description);
        el.title = description;
      }
      const active = finite(view.activeSubagents) || 0;
      const subCount = finite(readField(view, 'subagentCount')) || 0;
      const subSteps = finite(readField(view, 'subagentSteps')) || 0;
      const stepBit = subSteps > 0 ? (en() ? ' (' + compactNumber(subSteps) + copy.subSteps.trim() + ')' : '（' + compactNumber(subSteps) + copy.subSteps + '）') : '';
      const waiting = finite(view.waitingSubagents) || 0;
      const subOn = active > 0 || waiting > 0 || subCount > 0;
      this.showRow('row-subagent-status', subOn);
      const waitingText = waiting ? ' · ' + compactNumber(waiting) + (en() ? ' waiting' : ' 个等待中') : '';
      const runningText = compactNumber(active) + copy.subRunning + waitingText;
      const totalText = copy.subScheduled + compactNumber(subCount) + copy.subScheduledTail;
      const showBoth = host === 'codex' && subCount > 0 && view.availability !== 'cached' && view.availability !== 'remote_stale';
      this.text('#val-subagent-status', subOn ? (showBoth ? runningText + ' · ' + totalText : active > 0 ? runningText : totalText) + stepBit : '—');
      let note = readField(view, 'sessionStatusNote') || (view.association === 'recent-session' ? copy.recent : '');
      if (!readField(view, 'sessionStatusNote')) {
        if (view.availability === 'remote_unbridged') note = copy.remoteUnbridged;
        else if (view.availability === 'remote_stale') note = copy.remoteStale;
        else if (view.availability === 'cached') note = copy.cachedNote;
        else if (view.availability === 'partial') note = copy.partialNote;
        else if (view.waitingForAgent) note = en() ? 'Waiting for another agent' : '正在等待其他智能体';
      }
      const noteEl = this.shadow.querySelector('#hud-session-status-note');
      if (noteEl) {
        noteEl.hidden = !note;
        noteEl.textContent = note ? String(note) : '';
      }
      const known = value => cacheKnown ? value : null;
      this.text('#val-cache-hit', view.cacheHitRatio == null ? '—' : compactPercent(view.cacheHitRatio));
      this.text('#val-uncached-in', fullTok(known(tokens.uncachedInput)));
      this.text('#val-cached-read', fullTok(known(tokens.cacheRead)));
      const write = known(tokens.cacheWrite);
      const showWrite = !cacheKnown || (finite(write) || 0) > 0;
      this.showRow('row-cache-write', showWrite);
      this.text('#val-cache-write', !cacheKnown ? '—' : fullTok(write));
      this.text('#val-output-tok', fullTok(tokens.output));
      const reasoning = finite(tokens.reasoningOutput ?? readField(view, 'reasoningOutput'));
      const candidate = finite(tokens.candidateOutput ?? tokens.candidate ?? readField(view, 'candidateOutput')) ??
        (reasoning != null && finite(tokens.output) != null ? Math.max(0, tokens.output - reasoning) : null);
      const showReason = (reasoning || 0) > 0;
      this.showRow('row-reasoning-tok', showReason);
      this.text('#val-reasoning-tok', showReason ? compactNumber(reasoning || 0) + ' / ' + compactNumber(candidate || 0) + ' tok' : '0 / 0 tok');
      this.text('#val-est-cost', formatCost(detail.estimatedUsd ?? readField(view, 'estimatedUsd'), readField(view, 'unpricedSteps')));
      this.text('#val-cache-saved', formatCost(detail.estimatedSavedUsd ?? readField(view, 'estimatedSavedUsd')));
      const role = this.shadow.querySelector('#pop-ctx-role');
      if (role) { role.hidden = true; role.textContent = ''; }
      this.text('#pop-ctx-pct', view.contextFillRatio == null ? '—' : (view.contextIsApproximate ? '~' : '') + compactPercent(view.contextFillRatio));
      const used = finite(readField(view, 'contextUsedTokens'));
      const limit = finite(readField(view, 'contextLimitTokens'));
      const formatCapacity = host === 'codex' && view.contextIsApproximate === false ? fullNumber : compactNumber;
      this.text('#pop-ctx-capacity', formatCapacity(used) + ' / ' + (view.contextIsApproximate && limit != null ? '~' : '') + formatCapacity(limit));
      const layout = segmentPercents(view);
      if (layout.explicit) {
        this.text('#val-seg-sys', fullTok(layout.tokens.sys));
        this.text('#val-seg-tool', fullTok(layout.tokens.tool));
        this.text('#val-seg-msg', fullTok(layout.tokens.msg));
      } else {
        this.text('#val-seg-sys', '—');
        this.text('#val-seg-tool', '—');
        this.text('#val-seg-msg', '—');
      }
      const stepHit = finite(readField(view, 'lastStepCacheHitRatio'));
      this.text('#val-ctx-step-cache', stepHit == null ? '—' : compactPercent(stepHit));
      const peak = finite(readField(view, 'peakContextTokens'));
      const splitModel = stages.length > 1 && view.activeModelCompactionCount != null;
      const modelPeak = finite(view.activeModelPeakContextTokens);
      if (host === 'codex') {
        const note = en() ? 'Highest recorded request usage, including compaction requests.' : '按实际请求记录取峰值，包含上下文压缩请求。';
        this.shadow.querySelector('#lbl-ctx-peak').setAttribute('title', note);
      }
      this.text('#lbl-ctx-peak', splitModel ? (en() ? 'Peak · model / session' : '峰值（当前模型 / 会话）') : copy.peak);
      this.text('#val-ctx-peak', splitModel ? compactNumber(modelPeak) + ' / ' + fullTok(peak) : fullTok(peak));
      this.text('#lbl-ctx-compactions', splitModel ? (en() ? 'Compactions · model / session' : '压缩（当前模型 / 会话）') : copy.compactions);
      const compactions = Number.isFinite(view.compactionCount) ? compactNumber(Math.max(0, Math.floor(view.compactionCount))) + (en() ? '' : ' 次') : '—';
      this.text('#val-ctx-compactions', (splitModel ? compactNumber(view.activeModelCompactionCount) + ' / ' : '') + compactions);
      const modelName = view.modelShortName || (Array.isArray(detail.usedModels) && detail.usedModels[0]) || '—';
      this.text('#val-ctx-model', modelName);
      const wrap = this.shadow.querySelector('#hud-ctx-stages-wrap');
      const showStages = stages.some(stage => !stage.isActive) && shouldShowStages(view, stages);
      const activeStage = contextStage || (stages.some(stage => stage.isActive !== undefined) ? undefined : stages.at(-1));
      this.text('#lbl-ctx-stages', splitModel ? (en() ? 'Prior models' : '曾用模型') : copy.stages);
      if (role && activeStage && stageRoleBadge(activeStage)) {
        role.hidden = false; role.textContent = stageRoleBadge(activeStage);
        role.className = 'hud-role-badge is-role-' + (['plan', 'planner'].includes(activeStage.role) ? 'planner' : 'executor');
      }
      this.setModelTag(stages.length > 1 ? (activeStage?.shortLabel || activeStage?.modelDisplayName || view.modelShortName || '') : '');
      this.showRow('row-ctx-model', !showStages);
      if (cached) {
        const at = finite(view.updatedAtMs);
        this.text('#pop-ctx-prefix', copy.cachedNote + (at ? ' · ' + new Date(at).toLocaleTimeString([], { hour12: false }) : ''));
      } else if (showStages) this.text('#pop-ctx-prefix', copy.context + ' · ' + (activeStage?.shortLabel || activeStage?.modelDisplayName || modelName));
      else this.text('#pop-ctx-prefix', copy.context);
      if (wrap) wrap.hidden = !showStages;
      renderStages(this.shadow.querySelector('#hud-ctx-stages-list'), showStages ? stages.filter(stage => !stage.isActive) : [], this.dark);
      this.refreshProgress();
      this.buttons.session.setAttribute('aria-label', copy.title + ': ' + sessionText(view));
      this.buttons.tokens.setAttribute('aria-label', copy.usage + ': ' + tokenText(view));
      this.buttons.context.setAttribute('aria-label', copy.context + ': ' + contextText(view) + '; ' + copy.compactions + ': ' + count);
      this.updateExactSummaries(view);
    }
    updateExactSummaries(view) {
      const d = view.detail || {}, t = d.tokens || {};
      const exact = n => finite(n) == null ? '—' : String(n);
      const fixed = n => finite(n) == null ? '—' : Number(n).toFixed(2);
      this.shadow.querySelector('.hud-container').setAttribute('data-availability', view.availability || 'ready');
      this.popovers.session.setAttribute('data-exact-summary', 'turns=' + exact(view.turnCount) + '; steps=' + exact(readField(view, 'stepCount')) + '; modelSec=' + fixed(d.modelDurationSec) + '; toolSec=' + fixed(d.toolDurationSec) + '; ttftSec=' + fixed(d.ttftSec) + '; tps=' + exact(turnSpeed(view)) + '; latestTps=' + exact(speedSample(view, 'latestTps')) + '; compactions=' + exact(view.compactionCount));
      this.popovers.tokens.setAttribute('data-exact-summary', 'total=' + exact(view.totalTokens) + '; uncachedInput=' + exact(t.uncachedInput) + '; cachedRead=' + exact(t.cacheRead) + '; cacheWrite=' + exact(t.cacheWrite) + '; output=' + exact(t.output) + '; reasoning=' + exact(t.reasoningOutput) + '; reply=' + exact(t.candidateOutput ?? readField(view, 'candidateOutput')));
      this.popovers.context.setAttribute('data-exact-summary', 'used=' + exact(view.contextUsedTokens) + '; capacity=' + exact(view.contextLimitTokens) + '; peak=' + exact(view.peakContextTokens) + '; compactions=' + exact(view.compactionCount) + '; modelCompactions=' + exact(view.activeModelCompactionCount ?? normalizeStages(view).find(stage => stage.isActive)?.compactionCount ?? view.compactionCount) + '; model=' + (normalizeStages(view).find(stage => stage.isActive)?.modelDisplayName || view.modelShortName || ''));
      const modelTurn = formatDuration(readField(view, 'currentTurnModelDurationSeconds')), toolTurn = formatDuration(readField(view, 'currentTurnToolDurationSeconds'));
      this.shadow.querySelector('#val-turn-dur')?.setAttribute('aria-description', en() ? 'Current turn: model ' + modelTurn + ', tools ' + toolTurn + '.' : '本轮模型用时 ' + modelTurn + '，工具用时 ' + toolTurn + '。');
      const descriptions = en() ? {
        'val-ttft': 'Mean time to first token across completed model steps.',
        'val-ttft-latest': 'Time to first token of the latest measured step.',
        'val-est-cost': 'Equivalent API cost based on model prices; not the subscription charge.', 'val-cache-saved': 'Estimated input cost saved by cache reads.',
      } : {
        'val-ttft': '已完成模型步骤的平均首字延迟。',
        'val-ttft-latest': '最近有效模型步骤的首字延迟。',
        'val-est-cost': '按模型单价折算的等效 API 费用，并非订阅扣费。', 'val-cache-saved': '缓存读取相对普通输入节省的估算费用。',
      };
      for (const [id, description] of Object.entries(descriptions)) this.shadow.querySelector('#' + id)?.setAttribute('aria-description', description);
    }
    paintUnavailable(metrics) {
      this.paintNewChat();
      const label = metrics.availability === 'loading' ? (en() ? 'Loading…' : '加载中…') : (en() ? 'No data' : '暂无数据');
      this.text('.hud-turn-text', label);
      this.buttons.session.setAttribute('aria-label', copy.title + ': ' + label);
      this.shadow.querySelector('.hud-container').setAttribute('data-availability', metrics.availability);
      for (const popover of Object.values(this.popovers)) popover.removeAttribute('data-exact-summary');
      this.setSkeleton(metrics.availability === 'loading');
    }
    renderPopovers(metrics) {
      if (!metrics) return;
      if (metrics.availability === 'new_chat') { this.paintNewChat(); return; }
      if (metrics.availability === 'loading' || metrics.availability === 'unavailable') { this.paintUnavailable(metrics); return; }
      this.paint(this.withLiveTurn(metrics));
    }
    apply(metrics) {
      if (!acceptMetricsPacket(this.cursor, metrics)) return false;
      if (!this.cursor || metrics.sessionRevision !== this.cursor.sessionRevision) { this.shownTokens = null; this.stopTicker(); this.resetTurnClock(); this.turnHighWaterMark = null; this.frozenClockSnapshot = null; this.settledIdleTurnState = null; this.streamResumeAtMs = null; this.lastDomStreaming = undefined; }
      this.cursor = { sessionRevision: metrics.sessionRevision, metricsSequence: metrics.metricsSequence };
      this.metrics = metrics;
      this.updateTurnClock(metrics, true);
      for (const clock of [this.turnClock, this.modelClock, this.toolClock]) if (clock) clock.lastTick = Math.round(this.clockSeconds(clock));
      this.setSkeleton(metrics.availability === 'loading');
      if (metrics.availability === 'new_chat') {
        this.paintNewChat();
        if (this.open) onViewport();
        return true;
      }
      this.renderPopovers(metrics);
      if (this.open) onViewport();
      return true;
    }
    refreshProgress() {
      const ratio = this.metrics?.contextFillRatio;
      const layout = segmentPercents(this.metrics);
      const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
      for (const id of ['hud-meter-sys', 'hud-meter-tool', 'hud-meter-msg']) {
        const el = this.shadow.querySelector('#' + id);
        if (el) el.setAttribute('width', '0');
      }
      if (this.fillEl) {
        this.fillEl.setAttribute('width', String(54 * clamped));
        this.fillEl.style.fill = computeContextProgressColor(clamped, this.dark);
      }
      const track = this.shadow.querySelector('#pop-ctx-track');
      if (track) {
        if (Number.isFinite(ratio)) track.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
        else track.removeAttribute('aria-valuenow');
        // A compacted sample can carry a total with no input/output breakdown.
        track.style.backgroundImage = !layout.explicit && clamped > 0
          ? 'linear-gradient(to right, ' + computeContextProgressColor(clamped, this.dark) + ' ' + clamped * 100 + '%, transparent 0)' : '';
      }
      const setW = (sel, n) => {
        const el = this.shadow.querySelector(sel);
        if (el) el.style.width = (Math.round((n || 0) * 1000) / 1000) + '%';
      };
      setW('#seg-sys', layout.sys);
      setW('#seg-tool', layout.tool);
      setW('#seg-msg', layout.msg);
    }
    clear(packet) {
      if (!acceptMetricsPacket(this.cursor, packet)) return false;
      this.cursor = { sessionRevision: packet.sessionRevision, metricsSequence: packet.metricsSequence };
      this.metrics = null; this.shownTokens = null; this.turnHighWaterMark = null; this.frozenClockSnapshot = null; this.settledIdleTurnState = null; this.streamResumeAtMs = null; this.lastDomStreaming = undefined; this.stopTicker(); this.resetTurnClock(); this.close();
      this.paintNewChat();
      this.text('.hud-turn-text', copy.waiting);
      this.shadow.querySelector('.hud-container').setAttribute('data-availability', 'loading');
      for (const [id, label] of Object.entries({ session: copy.title, tokens: copy.usage, context: copy.context })) {
        this.buttons[id].setAttribute('aria-label', label);
      }
      this.refreshProgress();
      this.setSkeleton(true);
      return true;
    }
    dispose() {
      this.close(); this.disposed = true; this.stopTicker(); this.resetTurnClock(); this.resizeObserver?.disconnect(); this.spacer?.remove(); this.root.remove();
    }
  }

  const instances = new Map();
  let observer, themeObserver, themeMedia, routeTimer, lastReport, syncTimer, viewportFrame;
  let syncDue = Infinity;
  let inputMode = 'keyboard';
  let disposed = false;

  function reportSlots(slots) {
    const report = JSON.stringify({ host, slots, hudMounted: slots.length > 0 });
    if (report !== lastReport && typeof global.__gptboxHudBridge === 'function') { global.__gptboxHudBridge(report); lastReport = report; }
  }

  function clearInstances() {
    for (const inst of instances.values()) inst.dispose();
    instances.clear();
  }

  function surfaceSelector() {
    return (selectors.composer && selectors.composer.surface) || '';
  }

  const HEALTH_MS = 1500;
  const STREAMING_STATE = '[data-is-streaming="true"], [data-streaming="true"], [data-state="streaming"]';
  const FOREGROUND_SELECTOR = STREAMING_STATE + ', [data-testid="input-cancel-button"], [data-testid="stop-button"], [data-testid="stop-generating-button"], [data-testid="agent-loading"]';
  const STREAMING_SELECTOR = FOREGROUND_SELECTOR + ', [data-testid="ephemeral-tool-status"], [data-testid="status-loading-spinner"], .animate-shimmer-text, button[aria-label*="stop" i], button[aria-label*="停止"]';
  const EMBEDDED_CARD = NESTED_CARD + ', [data-testid="idle-status-text"]';
  const EMBEDDED_NON_FOREGROUND_CARD = SUBAGENT_CARD + ', [data-testid="running-items-card"], [data-testid="idle-status-text"]';
  const STOP_LABEL = /^(?:Stop generating|Stop|Cancel generation|Cancel\s*[（(][^）)]+[）)]|停止生成|停止|中断|取消\s*[（(][^）)]+[）)])$/i;

  function listNodes(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try { return [...root.querySelectorAll(selector)].filter(node => !node.closest('[hidden], [aria-hidden="true"], [data-gptbox-hud]') && isRenderedComposer(node, false)); } catch { return []; }
  }

  function isInsideNestedSubpane(view, node) {
    if (!node || typeof node.closest !== 'function') return false;
    const nested = node.closest(LOCAL_PANE_SCOPE + ', [data-testid="conversation-view"]');
    return !!nested && nested !== view && (typeof view.contains !== 'function' || view.contains(nested));
  }

  function paneKindOf(view) {
    if (!view || typeof view.closest !== 'function') return 'main';
    if (view.closest('[data-testid="side-question-tab-conversation"], [data-testid="side-question-tab-content"]')) return 'btw';
    if (view.closest('[data-testid="subagent-tab-conversation"], [data-testid="subagent-tab-content"], [data-media-drop-scope="subpane"]')) return 'subagent';
    return 'main';
  }

  function readModelSignal(root) {
    const scopes = root ? [root] : [];
    for (const scope of scopes) {
      const trigger = listNodes(scope, selectors.modelTrigger || '[data-testid="model-selector-trigger"]').find(node => !isInsideNestedSubpane(scope, node));
      if (!trigger) continue;
      const modelId = trigger.getAttribute('data-model-id') || trigger.getAttribute('data-model') || '';
      const cap = Number(trigger.getAttribute('data-context-window'));
      return {
        modelId: /^[\w./:+-]{1,160}$/.test(modelId) ? modelId : '',
        modelCapacity: Number.isInteger(cap) && cap >= 4096 ? cap : undefined,
      };
    }
    return { modelId: '', modelCapacity: undefined };
  }

  function readRunningSubagents(view) {
    const cards = listNodes(view, SUBAGENT_CARD);
    const ids = new Set(), running = new Set();
    const busy = '[data-testid="input-cancel-button"], [data-testid="agent-loading"], [data-state="streaming"], [data-state="running"], [data-testid="status-loading-spinner"], [data-testid="running-subagent-steps-toggle"]';
    const inactive = /^(?:idle|done|complete[d]?|stopped|killed|aborted|cancelled|canceled|failed|error|paused|blocked|waiting|standing[ _-]?by|needs[ _-]?(?:input|attention|approval|you))$/i;
    const stopped = node => inactive.test(node.getAttribute('data-agent-state-dot') || '') ||
      inactive.test(node.getAttribute('data-state') || '') || inactive.test((node.getAttribute('data-testid') || '').replace(/^agent-status-/, ''));
    for (const card of cards) {
      if (isInsideNestedSubpane(view, card) || card.parentElement?.closest(SUBAGENT_CARD) || card.closest('[data-testid="subagent-permission-source"]')) continue;
      const id = normalizeThreadId(card.getAttribute('data-subagent-id') || card.getAttribute('data-thread-id') ||
        card.getAttribute('data-conversation-id') || card.getAttribute('data-cascade-id'));
      if (id) ids.add(id);
      if (stopped(card) || listNodes(card, '[data-agent-state-dot], [data-testid^="agent-status-"]').some(stopped)) continue;
      if (card.matches(busy) || listNodes(card, busy).some(node => !isInsideNestedSubpane(view, node))) running.add(id || card);
    }
    return { count: running.size, ids: [...ids].slice(0, 32) };
  }

  function probePaneActivity(view, metrics) {
    const idle = { isStreaming: false, activityPhase: 'idle', isSubagentRunning: false, runningSubagentCount: 0, childConversationIds: [], paneKind: paneKindOf(view) };
    if (!view || typeof view.querySelectorAll !== 'function') return idle;
    const kind = idle.paneKind;
    const isSubagentPane = kind === 'subagent';
    const subagents = readRunningSubagents(view);
    idle.isSubagentRunning = subagents.count > 0;
    idle.runningSubagentCount = subagents.count;
    idle.childConversationIds = subagents.ids;
    const worker = host === 'codex' && (isSubagentPane || metrics?.sessionRole === 'subagent');
    const hasIdleStatusBanner = (kind === 'main' || worker) &&
      listNodes(view, '[data-testid="idle-status-text"]').some(node => {
        if (isInsideNestedSubpane(view, node) || !(node.textContent || '').trim()) return false;
        const card = node.closest(NESTED_CARD);
        return !card || !view.contains(card);
      });
    let hasForegroundTurn = false, hasWorkerLoader = false;
    for (const node of listNodes(view, FOREGROUND_SELECTOR)) {
      if (hasForegroundTurn) break;
      const testId = node.getAttribute?.('data-testid') || '';
      if (isInsideNestedSubpane(view, node)) continue;
      const card = node.closest(EMBEDDED_CARD);
      if (card && card !== view && view.contains(card)) continue;
      // A completed turn may leave its loader mounted while the next turn starts.
      if (testId === 'agent-loading' && !node.matches(STREAMING_STATE)) {
        if (hasIdleStatusBanner) continue;
        // A bare worker loader can survive both completion and disconnection.
        // Wait for an actual status, a stop control, or the worker log.
        if (worker) { hasWorkerLoader = true; continue; }
      }
      if (VOICE_RE.test([testId, node.getAttribute?.('aria-label'), node.getAttribute?.('title'), typeof node.className === 'string' ? node.className : ''].join(' '))) continue;
      hasForegroundTurn = true;
    }
    if (isSubagentPane && listNodes(view, '[data-testid="browser-subagent-thinking"], [data-testid="running-subagent-steps-toggle"], [data-testid="running-subagent-browser-steps"]')
      .some(node => !isInsideNestedSubpane(view, node) && !node.closest(SUBAGENT_CARD))) hasForegroundTurn = true;
    if (!hasForegroundTurn) {
      for (const btn of listNodes(view, 'button, [role="button"]')) {
        if (hasForegroundTurn) break;
        if (isInsideNestedSubpane(view, btn) || (btn.closest?.(EMBEDDED_CARD) && btn.closest(EMBEDDED_CARD) !== view)) continue;
        if (btn.closest(MESSAGE_CONTENT)) continue;
        if (typeof btn.closest === 'function' && btn.closest('[role="menu"], [role="listbox"], [role="dialog"], [data-select-popup]')) continue;
        const testId = (btn.getAttribute?.('data-testid') || '').toLowerCase();
        const blob = [testId, typeof btn.className === 'string' ? btn.className : '', btn.getAttribute?.('aria-label'), btn.getAttribute?.('title'), btn.textContent].join(' ');
        if (VOICE_RE.test(blob)) continue;
        const label = (btn.getAttribute?.('aria-label') || btn.getAttribute?.('title') || btn.textContent || '').trim();
        if (STOP_LABEL.test(label) || (/(?:cancel|stop)/i.test(testId) && /^(?:Cancel|取消)$/i.test(label)) || (isSubagentPane && /^(?:Stop subagent|停止子智能体)$/i.test(label))) hasForegroundTurn = true;
      }
    }
    let hasApprovalWait = false, hasEphemeralToolRunning = false, hasEphemeralThinking = false;
    for (const node of listNodes(view, '[data-testid="ephemeral-tool-status"]')) {
      if (isInsideNestedSubpane(view, node) || node.closest(SUBAGENT_CARD)) continue;
      const statusText = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!statusText) continue;
      if (/(?:Waiting for (?:your )?approval|Awaiting approval|Needs? approval|等待(?:您的)?批准|等待审批|需要批准)/i.test(statusText)) hasApprovalWait = true;
      else if (/^(?:Thinking\b|Thought\b|Compacting\b|思考|正在思考|思维|压缩)/i.test(statusText)) hasEphemeralThinking = true;
      else hasEphemeralToolRunning = true;
    }
    const embedded = node => {
      if (typeof node?.closest !== 'function') return false;
      const card = node.closest(EMBEDDED_NON_FOREGROUND_CARD);
      return !!(card && card !== view);
    };
    let hasTaskSpinner = false;
    for (const node of listNodes(view, '[data-testid="status-loading-spinner"]')) {
      if (!isInsideNestedSubpane(view, node) && !embedded(node)) { hasTaskSpinner = true; break; }
    }
    let hasToolCardShimmer = false, hasModelThinkingShimmer = false;
    for (const node of listNodes(view, '.animate-shimmer-text')) {
      if (isInsideNestedSubpane(view, node) || embedded(node)) continue;
      const parentTestId = node.closest?.('[data-testid]')?.getAttribute?.('data-testid') || '';
      if (parentTestId === 'idle-status-text') continue;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      if (parentTestId === 'agent-loading' || /^(?:Thinking\b|Thought\b|Compacting\b|思考|正在思考|思维|压缩)/i.test(text)) hasModelThinkingShimmer = true;
      else if (text) hasToolCardShimmer = true;
    }
    if (hasWorkerLoader && (hasApprovalWait || hasEphemeralThinking || hasEphemeralToolRunning || hasModelThinkingShimmer))
      hasForegroundTurn = true;
    const phase = !hasForegroundTurn ? 'idle'
      : (hasApprovalWait && !hasModelThinkingShimmer && !hasEphemeralThinking && !hasToolCardShimmer && !hasEphemeralToolRunning) ? 'idle'
      : (hasEphemeralToolRunning || hasToolCardShimmer || hasTaskSpinner) ? 'executing'
      : 'generating';
    return { ...idle, isStreaming: phase !== 'idle', activityPhase: phase, waitingApproval: hasForegroundTurn && hasApprovalWait && phase === 'idle' };
  }
  const historyRestore = [];

  function ensurePersistentObserver() {
    if (!observer || typeof document === 'undefined' || !document.documentElement) return;
    try {
      // Stay on the document root so ChatGPT.app tab/thread swaps (often attribute-only)
      // always rediscover the visible .ProseMirror / ComposerLayoutFooter.
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    } catch { /* ignore */ }
  }

  function retargetObserver() {
    ensurePersistentObserver();
  }

  function healthCheck() {
    if (disposed || typeof document === 'undefined' || document.hidden) return;
    ensurePersistentObserver();
    sync();
  }

  function hookHistory() {
    const hist = global.history;
    if (!hist || hookHistory.done) return;
    for (const name of ['pushState', 'replaceState']) {
      const orig = hist[name];
      if (typeof orig !== 'function') continue;
      const wrapped = function () {
        const result = orig.apply(this, arguments);
        try { onRoute(); } catch { /* ignore */ }
        return result;
      };
      try {
        hist[name] = wrapped;
        historyRestore.push([hist, name, orig]);
      } catch { /* ignore */ }
    }
    hookHistory.done = true;
  }

  function unhookHistory() {
    for (const [hist, name, orig] of historyRestore) {
      try { hist[name] = orig; } catch { /* ignore */ }
    }
    historyRestore.length = 0;
    hookHistory.done = false;
  }

  function modeNameFromLabel(label) {
    const text = String(label || '').replace(/\s+/g, ' ').trim();
    const zh = text.match(/当前模式[:：]\s*(.+)$/);
    const en = zh ? null : text.match(/current mode[:：]\s*(.+)$/i);
    const raw = (zh ? zh[1] : en ? en[1] : '').trim();
    return raw.replace(/\s*(?:\([^)]*\)|（[^）]*）)\s*$/, '').replace(/[。.,!！?？;；]+$/, '').trim();
  }

  function isChatModeName(name) {
    return /^(?:chatgpt|chat gpt|chat|聊天)$/i.test(String(name || '').trim());
  }

  function isAskChatLabel(value) {
    return /询问\s*ChatGPT|Ask ChatGPT/i.test(String(value || ''));
  }

  function isAskChatCopy(value) {
    return /^(?:询问\s*ChatGPT|Ask ChatGPT)$/i.test(String(value || '').replace(/\s+/g, ' ').trim());
  }

  function isAskChatNode(node) {
    if (!node) return false;
    return isAskChatLabel(node.getAttribute?.('aria-label'))
      || isAskChatCopy(node.getAttribute?.('placeholder'))
      || isAskChatCopy(node.getAttribute?.('data-placeholder'))
      || isAskChatCopy(node.textContent);
  }

  function isCodexWorkEditor(el) {
    if (el.closest?.('[data-codex-composer="false"]')) return false;
    const work = el.closest?.('[data-codex-composer="true"]');
    const root = el.closest?.('[data-codex-composer-root]');
    if (isAskChatNode(el) || isAskChatNode(work) || isAskChatNode(root)) return false;
    const hasUnifiedShell = [...document.querySelectorAll('[data-codex-composer="true"], [data-codex-composer-root]')]
      .some(node => !node.closest('[hidden], [aria-hidden="true"]') && isRenderedComposer(node, false));
    if (hasUnifiedShell) {
      return Boolean(work && !work.closest('[hidden], [aria-hidden="true"]') && isRenderedComposer(work, false) && isRenderedComposer(el, layoutAvailable([el])));
    }
    return true;
  }

  function visibleCodexWorkComposer() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return false;
    const nodes = [...document.querySelectorAll('[data-codex-composer="true"]')].filter(
      el => !el.closest('[hidden], [aria-hidden="true"], [data-gptbox-hud]')
    );
    const geometry = layoutAvailable(nodes);
    return nodes.some(el => {
      if (!isRenderedComposer(el, false)) return false;
      if (!isRenderedComposer(el, geometry) && ![...el.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"]')].some(editor => isRenderedComposer(editor, layoutAvailable([editor])))) return false;
      if (isAskChatNode(el)) return false;
      const editors = el.querySelectorAll?.('[contenteditable="true"], textarea, [role="textbox"]') || [];
      for (const editor of editors) {
        if (isAskChatNode(editor)) return false;
      }
      return true;
    });
  }

  function composerRootAsksChat() {
    const roots = [...document.querySelectorAll('[data-codex-composer-root]')].filter(
      el => !el.closest('[hidden], [aria-hidden="true"], [data-gptbox-hud]')
    );
    const geometry = layoutAvailable(roots);
    return roots.some(root => {
      if (!isRenderedComposer(root, geometry)) return false;
      const editors = root.querySelectorAll?.('[contenteditable="true"], textarea, [role="textbox"]') || [];
      if (root.getAttribute('aria-label') && isAskChatLabel(root.getAttribute('aria-label'))) return true;
      for (const editor of editors) {
        if (isAskChatLabel(editor.getAttribute?.('aria-label') || '')) return true;
        if (isAskChatCopy(editor.textContent || '')) return true;
      }
      return false;
    });
  }

  // ChatGPT.app's cloud 「聊天」 surface is the mode switcher reading
  // 「当前模式：ChatGPT」, a selected 聊天 tab, or a visible 「询问 ChatGPT」 composer.
  // A bare `[data-codex-composer-root]` is not a work surface. Codex / 「工作」
  // keeps the dock when a visible `[data-codex-composer="true"]` reads
  // 「使用 ChatGPT Work」, even if the outer switcher still says ChatGPT.
  function isCloudChatSurface() {
    if (host !== 'codex' || typeof document === 'undefined' || !document.querySelectorAll) return false;
    if (visibleCodexWorkComposer()) return false;
    if (composerRootAsksChat()) return true;
    let namedMode = false;
    const controls = [...document.querySelectorAll('button[aria-label], [role="tab"]')].filter(
      el => !el.closest('[hidden], [aria-hidden="true"], [data-gptbox-hud]')
    );
    const ctrlGeometry = layoutAvailable(controls);
    for (const el of controls) {
      if (!isRenderedComposer(el, ctrlGeometry)) continue;
      const mode = modeNameFromLabel(el.getAttribute('aria-label') || '');
      if (mode) {
        namedMode = true;
        if (isChatModeName(mode)) return true;
        continue;
      }
      const selected = el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page';
      if (!selected || el.getAttribute('role') !== 'tab') continue;
      const name = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (isChatModeName(name)) return true;
    }

    const askers = [...document.querySelectorAll('textarea[placeholder], [contenteditable="true"][data-placeholder], [aria-label]')];
    const geometry = layoutAvailable(askers);
    for (const el of askers) {
      if (!isRenderedComposer(el, geometry)) continue;
      const ask = ['aria-label', 'placeholder', 'data-placeholder'].map(name => el.getAttribute(name) || '').join(' ');
      if (/询问\s*ChatGPT|Ask ChatGPT/i.test(ask)) return true;
    }
    return false;
  }

  function sync() {
    if (disposed || typeof document === 'undefined') return;
    if (isBlockedRoute() || isCloudChatSurface()) {
      clearInstances();
      reportSlots([]);
      return;
    }
    if (document.hidden) return;
    const composers = findComposers(document, selectors);
    const names = new Map();
    for (const pane of document.querySelectorAll('[data-pane-id]')) {
      const name = pane.getAttribute('data-pane-id');
      names.set(name, (names.get(name) || 0) + 1);
    }
    const seen = new Set(), slots = [];
    for (const el of composers) {
      const separate = separatePane(el, composers);
      const conversationId = extractConversationId(el, undefined, composers, separate);
      const slot = paneSlotId(el, separate, names);
      if (seen.has(slot)) continue;
      seen.add(slot);
      let inst = instances.get(slot);
      if (!inst) {
        inst = new HudInstance(slot, el);
        inst.conversationId = conversationId;
        instances.set(slot, inst);
      } else if (inst.conversationId !== conversationId) {
        // A SPA conversation switch invalidates data without replacing the dock.
        const becameNew = !conversationId;
        inst.cursor = null;
        inst.clear({ sessionRevision: 0, metricsSequence: 0 });
        inst.cursor = null;
        inst.bindingId = bindingEpoch + '-' + (++nextBinding);
        inst.conversationId = conversationId;
        if (becameNew && host !== 'cursor-grok') inst.paintNewChat();
      }
      inst.hostEl = el;
      inst.separatePane = separate;
      const root = inst.activityRoot();
      const live = probePaneActivity(root, inst.metrics);
      const model = readModelSignal(root);
      slots.push({
        paneSlotId: slot, conversationId, bindingId: inst.bindingId,
        isStreaming: live.isStreaming, activityPhase: live.activityPhase,
        isSubagentRunning: live.isSubagentRunning, runningSubagentCount: live.runningSubagentCount,
        paneKind: live.paneKind, waitingApproval: live.waitingApproval === true,
        ...(live.childConversationIds.length ? { childConversationIds: live.childConversationIds } : {}),
        ...(model.modelId ? { modelId: model.modelId } : {}),
        ...(model.modelCapacity ? { modelCapacity: model.modelCapacity } : {}),
      });
      inst.mount(composerSurface(el));
      if (!conversationId && host !== 'cursor-grok') {
        const metrics = inst.metrics;
        const label = metrics && (readField(metrics, 'remoteHostLabel') || metrics.remoteHostLabel);
        const keep = !!metrics && (
          metrics.availability === 'new_chat' ||
          metrics.availability === 'remote_stale' ||
          metrics.availability === 'remote_unbridged' ||
          metrics.association === 'remote' ||
          (typeof label === 'string' && label.trim().length > 0)
        );
        if (!keep) {
          if (metrics) {
            inst.cursor = null;
            inst.clear({ sessionRevision: 0, metricsSequence: 0 });
          }
          inst.paintNewChat();
        }
      } else if (inst.metrics) { inst.updateTurnClock(inst.metrics); inst.tickTurnClock(); inst.paintActivity(inst.metrics); }
    }
    for (const [slot, inst] of instances) {
      if (!seen.has(slot)) { inst.dispose(); instances.delete(slot); }
    }
    retargetObserver(composers);
    reportSlots(slots);
  }

  function mutationDelay(records) {
    let delay = Infinity;
    const element = node => node?.nodeType === 1 ? node : node?.parentElement;
    const owned = node => !!element(node)?.closest('[data-gptbox-hud]');
    const urgentSelector = [STREAMING_SELECTOR, selectors.modelTrigger, selectors.composer?.inputBox, selectors.composer?.surface].filter(Boolean).join(', ');
    const urgent = node => {
      const el = element(node);
      return !!el && (el.matches(urgentSelector) || !!el.querySelector(urgentSelector));
    };
    const inComposer = node => !!element(node)?.closest(selectors.composer?.inputBox || 'textarea, [contenteditable="true"]');
    const inTranscript = node => {
      const el = element(node);
      if (!el || inComposer(el)) return false;
      return !!el.closest('article, [data-message-id], [data-message-author-role], .rendered-markdown, [data-testid="conversation-turn"]');
    };
    for (const record of records) {
      if (owned(record.target)) continue;
      if (record.type === 'characterData' && inTranscript(record.target)) continue;
      if (record.type === 'attributes') {
        const core = /^data-/.test(record.attributeName || '') || urgent(record.target);
        delay = Math.min(delay, core ? 20 : 60);
      } else if (record.type === 'characterData') {
        delay = Math.min(delay, element(record.target)?.closest(selectors.composer?.inputBox || 'textarea') ? 20 : 140);
      } else {
        const nodes = [...record.addedNodes, ...record.removedNodes].filter(node => !owned(node));
        if (!nodes.length) continue;
        if (nodes.some(urgent) || element(record.target)?.closest(selectors.composer?.inputBox || 'textarea')) delay = Math.min(delay, 20);
        else delay = Math.min(delay, nodes.every(node => node.nodeType === 3) || element(record.target)?.closest('article, [data-message-id], [data-message-author-role], .rendered-markdown') ? 140 : 60);
      }
    }
    return delay;
  }
  function scheduleSync(delay = 60) {
    if (disposed || (typeof document !== 'undefined' && document.hidden)) return;
    const due = monotonicNow() + delay;
    if (syncTimer && syncDue <= due) return;
    clearTimeout(syncTimer);
    syncDue = due;
    syncTimer = setTimeout(() => { syncTimer = 0; syncDue = Infinity; sync(); }, delay);
  }

  function allowsUnboundMetrics(metrics) {
    if (!metrics) return false;
    if (metrics.availability === 'new_chat' || metrics.availability === 'remote_unbridged' || metrics.availability === 'remote_stale') return true;
    if (metrics.association === 'remote') return true;
    const label = readField(metrics, 'remoteHostLabel') || metrics.remoteHostLabel;
    return typeof label === 'string' && label.trim().length > 0;
  }

  function applyMetrics(metrics) {
    if (!metrics || disposed || (metrics.host && metrics.host !== host)) return false;
    const slot = metrics.paneSlotId || 'main';
    let inst = instances.get(slot);
    if (!inst) {
      sync();
      inst = instances.get(slot);
    }
    if (!inst || (metrics.paneBindingId && metrics.paneBindingId !== inst.bindingId) ||
        (inst.conversationId && inst.conversationId !== metrics.conversationId)) return false;
    if (!inst.conversationId && (host === 'codex' || host === 'antigravity') && !allowsUnboundMetrics(metrics)) return false;
    return inst.apply(metrics);
  }

  function clearMetrics(packet) {
    if (!packet || disposed) return false;
    const inst = instances.get(packet.paneSlotId);
    if (!inst || (packet.paneBindingId && packet.paneBindingId !== inst.bindingId)) return false;
    return inst.clear(packet);
  }

  function dispose() {
    disposed = true;
    unhookHistory();
    clearInterval(routeTimer);
    clearTimeout(syncTimer);
    if (viewportFrame) cancelAnimationFrame(viewportFrame);
    try { observer && observer.disconnect(); } catch { /* ignore */ }
    try { themeObserver && themeObserver.disconnect(); } catch { /* ignore */ }
    themeMedia?.removeEventListener?.('change', onTheme);
    try { global.removeEventListener('hashchange', onRoute); } catch { /* ignore */ }
    try { global.removeEventListener('popstate', onRoute); } catch { /* ignore */ }
    try { global.navigation?.removeEventListener?.('navigatesuccess', onRoute); } catch { /* ignore */ }
    try { global.removeEventListener('resize', onViewport); } catch { /* ignore */ }
    global.removeEventListener?.('scroll', onViewport, true);
    global.removeEventListener?.('pointerdown', onOutside, true);
    global.removeEventListener?.('keydown', onKey, true);
    global.removeEventListener?.('focusin', onFocus, true);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    global.visualViewport?.removeEventListener('resize', onViewport);
    global.visualViewport?.removeEventListener('scroll', onViewport);
    clearInstances();
    delete global[KEY];
  }

  function onRoute() { scheduleSync(0); }
  function onViewport() {
    if (disposed || document.hidden || viewportFrame) return;
    viewportFrame = requestAnimationFrame(() => {
      viewportFrame = 0;
      for (const inst of instances.values()) { inst.syncVerticalCentering(); if (inst.open) inst.positionCard(); }
    });
  }
  function onTheme() {
    for (const inst of instances.values()) {
      inst.dark = applyTheme(inst.root, inst.hostEl);
      inst.refreshProgress();
      if (inst.metrics) inst.renderPopovers(inst.metrics);
    }
    onViewport();
  }
  function onOutside(e) {
    inputMode = 'pointer';
    for (const inst of instances.values()) if (inst.open && !e.composedPath().includes(inst.root)) inst.close();
  }
  function onKey(e) {
    inputMode = 'keyboard';
    const shortcut = e.key === 'Escape' || e.key === 'F1' || e.key === '?' || ((e.metaKey || e.ctrlKey) && !['Meta', 'Control', 'Shift', 'Alt'].includes(e.key));
    if (!shortcut) return;
    for (const inst of instances.values()) {
      if (e.key === 'Escape' && inst.open && e.composedPath().includes(inst.root)) { e.preventDefault(); e.stopPropagation(); }
      inst.close();
    }
  }
  function onFocus(e) {
    for (const inst of instances.values()) if (inst.open && !e.composedPath().includes(inst.root)) inst.close();
  }
  function onVisibility() {
    clearInterval(routeTimer);
    routeTimer = 0;
    if (document.hidden) {
      clearTimeout(syncTimer); syncTimer = 0;
      if (viewportFrame) cancelAnimationFrame(viewportFrame);
      viewportFrame = 0;
      for (const inst of instances.values()) { inst.close(); inst.stopTicker(); inst.stopTurnClock(); }
    } else if (!disposed) {
      sync();
      // Resume running-turn clocks on their original monotonic anchors: the
      // elapsed hidden time is real turn time, so the readout catches up at once.
      for (const inst of instances.values()) { inst.startTurnClock(); inst.tickTurnClock(); }
      routeTimer = setInterval(healthCheck, HEALTH_MS);
    }
  }

  if (global[KEY] && typeof global[KEY].dispose === 'function') {
    try { global[KEY].dispose(); } catch { /* replace */ }
  }

  if (typeof document !== 'undefined') {
    observer = new MutationObserver(records => { const delay = mutationDelay(records); if (Number.isFinite(delay)) scheduleSync(delay); });
    ensurePersistentObserver();
    try {
      hookHistory();
      global.addEventListener('hashchange', onRoute);
      global.addEventListener('popstate', onRoute);
      // SPA pushState/replaceState route changes fire no popstate; the
      // Navigation API (Electron/Chromium) reports them without patching history.
      global.navigation?.addEventListener?.('navigatesuccess', onRoute);
      global.addEventListener('resize', onViewport);
      global.addEventListener('scroll', onViewport, { capture: true, passive: true });
      global.addEventListener('pointerdown', onOutside, true);
      global.addEventListener('keydown', onKey, true);
      global.addEventListener('focusin', onFocus, true);
      document.addEventListener('visibilitychange', onVisibility);
      global.visualViewport?.addEventListener('resize', onViewport);
      global.visualViewport?.addEventListener('scroll', onViewport, { passive: true });
    } catch { /* ignore */ }
    themeObserver = new MutationObserver(onTheme);
    for (const node of [document.documentElement, document.body]) if (node) themeObserver.observe(node, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-mode'] });
    if (typeof matchMedia === 'function') { themeMedia = matchMedia('(prefers-color-scheme: dark)'); themeMedia.addEventListener?.('change', onTheme); }
    onVisibility();
  }

  function relabel(inst) {
    const set = (sel, text) => { const el = inst.shadow?.querySelector(sel); if (el) el.textContent = text; };
    set('#pop-session-title', copy.session);
    set('#lbl-model-dur', copy.modelTime);
    set('#lbl-tool-dur', copy.toolTime);
    set('#lbl-ttft', copy.first);
    set('#lbl-tps', copy.speed);
    set('#lbl-turn-dur', copy.turn);
    set('#lbl-ttft-latest', copy.latestFirst);
    set('#lbl-tps-latest', copy.latestSpeed);
    set('#lbl-subagent-status', copy.agents);
    set('#pop-tokens-title', copy.usage);
    set('#lbl-cache-hit', copy.cache);
    set('#lbl-uncached-in', copy.input);
    set('#lbl-cached-read', copy.cacheRead);
    set('#lbl-cache-write', copy.cacheWrite);
    set('#lbl-output-tok', copy.output);
    set('#lbl-est-cost', copy.cost);
    set('#lbl-cache-saved', copy.saved);
    set('#pop-ctx-prefix', copy.context);
    set('#lbl-seg-sys', copy.segSys);
    set('#lbl-seg-tool', copy.segTool);
    set('#lbl-seg-msg', copy.segMsg);
    set('#lbl-ctx-step-cache', copy.stepCache);
    set('#lbl-ctx-peak', copy.peak);
    set('#lbl-ctx-compactions', copy.compactions);
    set('#lbl-ctx-model', copy.models);
    set('#lbl-ctx-stages', copy.stages);
    const reason = inst.shadow?.querySelector('#lbl-reasoning-tok');
    if (reason) reason.innerHTML = copy.reasoning + '<span class="hud-alias">' + escapeHtml(copy.reasoningAlias) + '</span>';
    set('.hud-cache-prefix', copy.cachePrefix);
    set('.hud-cache-label', copy.cacheLabel);
    const toolbar = inst.shadow?.querySelector('#hud-toolbar');
    if (toolbar) toolbar.setAttribute('aria-label', copy.details);
  }

  function setLanguage(mode) {
    language = normalizeHudLocale(mode);
    copy = COPY[language];
    for (const inst of instances.values()) {
      relabel(inst);
      if (inst.metrics) inst.renderPopovers(inst.metrics);
      else if (!inst.conversationId && host !== 'cursor-grok') inst.paintNewChat();
      for (const [id, label] of [['session', copy.session], ['tokens', copy.usage], ['context', copy.context]]) inst.popovers[id].setAttribute('aria-label', label);
      inst.shadow.querySelector('#pop-ctx-capacity').setAttribute('aria-label', copy.capacity);
      inst.shadow.querySelector('#pop-ctx-track').setAttribute('aria-label', copy.fill);
    }
  }

  const api = {
    reportBindings() { lastReport = ''; sync(); },
    applyMetrics, clearMetrics, dispose, sync, healthCheck, acceptMetricsPacket, extractConversationId, isSettingsRoute, scheduleSync, setLanguage,
    format: { compactNumber, formatDuration, formatPercent, formatUsd, sessionText, tokenText, contextText },
    geometry: { resolveVisibleHorizontalBounds, computeUpwardPopoverPosition, applyPopoverGeometry },
    probe: { findComposers: () => findComposers(document, selectors), composerSurface, splitSelectorList, probePaneActivity, paneKindOf, readModelSignal },
    computeContextProgressColor,
    theme: { parseCssColor, contrastRatio },
    instances, host,
  };
  global[KEY] = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
