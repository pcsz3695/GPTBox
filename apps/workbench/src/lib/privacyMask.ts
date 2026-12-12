import type {
  HostCapability,
  HostConnectionState,
  HostId,
  OmniBoxStateSnapshot,
  QuotaSnapshot,
  QuotaWindow,
} from '@omnibox/shared';

const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

// 保留 \n (0x0A) 与 \t (0x09)，剥离其余 ASCII 控制字符与 DEL
// eslint-disable-next-line no-control-regex
const BINARY_CONTROL_REGEX = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * 剥离 ANSI 控制序列、统一换行符为 LF 并清理二进制控制字符
 * @param {string} input
 * @returns {string}
 */
function stripAnsiAndControl(input: string) {
  const normalized = String(input ?? '').replace(/\r\n?/g, '\n');
  return normalized.replace(ANSI_ESCAPE_REGEX, '').replace(BINARY_CONTROL_REGEX, '');
}

export function redactSensitiveText(input: string, options: { redactSecrets?: boolean; redactPaths?: boolean; redactEmails?: boolean } = {}) {
  const redactSecrets = options.redactSecrets !== false;
  const redactPaths = options.redactPaths !== false;
  const redactEmails = options.redactEmails !== false;

  let text = stripAnsiAndControl(input);
  let redactionCount = 0;

  const applyRule = (regex: RegExp, replacer: string | ((...groups: string[]) => string)) => {
    text = text.replace(regex, (...args) => {
      redactionCount += 1;
      return typeof replacer === 'function' ? replacer(...args) : replacer;
    });
  };

  if (redactSecrets) {
    // 1. X-OmniBox-Access 本地一次性控制面口令
    applyRule(
      /(X-OmniBox-Access\s*[:=]\s*)([^\s"',;]+)/gi,
      (_m, prefix) => `${prefix}[REDACTED_OMNIBOX_TOKEN]`,
    );

    applyRule(
      /((?:(?:--)?csrf_token|x-codeium-csrf-token|ANTIGRAVITY_SERVER_CSRF_TOKEN)["']?\s*(?:[:=]\s*|\s+)["']?)[^"'\s,}]+/gi,
      (_m, prefix) => `${prefix}[REDACTED_CSRF]`,
    );

    // 2. Authorization: Bearer <token>
    applyRule(
      /(\bAuthorization\s*[:=]\s*Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
      (_m, prefix) => `${prefix}[REDACTED_BEARER]`,
    );

    // 3. 裸 Bearer <token>
    applyRule(
      /(\bBearer\s+)([A-Za-z0-9._~+/=-]{16,})/g,
      (_m, prefix) => `${prefix}[REDACTED_BEARER]`,
    );

    // 4. 标准三段式 JWT
    applyRule(
      /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{8,}\b/g,
      '[REDACTED_JWT]',
    );

    // 5. OpenAI / Anthropic / 通用 sk-* 密钥
    applyRule(
      /\bsk-(?:proj-|ant-|live-|test-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g,
      '[REDACTED_API_KEY]',
    );

    // 6. Google AIza* API Key
    applyRule(/\bAIza[0-9A-Za-z_-]{28,}\b/g, '[REDACTED_GOOGLE_KEY]');

    // 6b. xAI / GitHub / GitLab / AWS / npm / Slack 及环境变量、URL 内嵌凭证
    applyRule(/\bxai-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_XAI_KEY]');
    applyRule(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GITHUB_TOKEN]');
    applyRule(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_GITLAB_TOKEN]');
    applyRule(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
    applyRule(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED_NPM_TOKEN]');
    applyRule(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_SLACK_TOKEN]');
    applyRule(
      /(\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|XAI_API_KEY|GOOGLE_API_KEY|API_KEY|x-api-key)\s*[:=]\s*)(\S+)/gi,
      (_m, prefix) => `${prefix}[REDACTED_API_KEY]`,
    );
    applyRule(
      /(https?:\/\/)([^/\s:@]+):([^@\s]+)@/gi,
      (_m, scheme) => `${scheme}[REDACTED_URL_CREDENTIALS]@`,
    );

    // 7. HTTP Cookie / Set-Cookie 整行头
    applyRule(
      /(\b(?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi,
      (_m, prefix) => `${prefix}[REDACTED_COOKIE]`,
    );

    // 8. 敏感命名键值对（__Secure-*, csrf_token, access_token, refresh_token, cursorAuth/accessToken）
    applyRule(
      /((?:__Secure-[A-Za-z0-9_-]+|__Host-[A-Za-z0-9_-]+|cursorAuth\/accessToken|csrf_token|access_token|refresh_token)\s*[:=]\s*["']?)([^"'\s,;}{]+)(["']?)/gi,
      (_m, prefix, _secret, suffix) => `${prefix}[REDACTED_SECRET]${suffix}`,
    );
  }

  if (redactPaths) {
    const homeTail = (lead: string, slash: string) => `${lead}~${slash || ''}`;
    // file:///Users/<user>/... 与 file:///home/<user>/...（前置字符是 /，不能只靠空白边界）
    applyRule(
      /file:\/\/(?:localhost)?\/Users\/([^/\s"'`?#]+)(\/?)/gi,
      (_m, _user, slash) => `file:///~${slash || ''}`,
    );
    applyRule(
      /file:\/\/(?:localhost)?\/home\/([^/\s"'`?#]+)(\/?)/gi,
      (_m, _user, slash) => `file:///~${slash || ''}`,
    );
    // Windows 盘符路径先于 Unix，避免 C:/Users 被 /Users 规则吃掉盘符
    applyRule(
      /(^|[\s"'`(=:])[A-Za-z]:\\Users\\([^\\\s"'`):]+)(\\)?/gm,
      (_m, lead, _user, slash) => homeTail(lead, slash),
    );
    applyRule(
      /(^|[\s"'`(=:])[A-Za-z]:\\\\Users\\\\([^\\\s"'`):]+)(\\\\)?/gm,
      (_m, lead, _user, slash) => `${lead}~${slash ? '\\' : ''}`,
    );
    applyRule(
      /(^|[\s"'`(=:])[A-Za-z]:\/Users\/([^/\s"'`):]+)(\/?)/gm,
      (_m, lead, _user, slash) => homeTail(lead, slash),
    );
    // macOS / Linux 用户主目录，含引号结尾、无尾斜杠
    applyRule(
      /(^|[\s"'`(=:/])\/Users\/([^/\s"'`):]+)(\/?)/gm,
      (_m, lead, _user, slash) => homeTail(lead, slash),
    );
    applyRule(
      /(^|[\s"'`(=:/])\/home\/([^/\s"'`):]+)(\/?)/gm,
      (_m, lead, _user, slash) => homeTail(lead, slash),
    );
  }

  if (redactEmails) {
    applyRule(
      /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
      (_m, firstChar, domain) => `${firstChar}***@${domain}`,
    );
  }

  return { text, redactionCount };
}

export interface HostStaticMeta {
  id: HostId;
  title: string;
  shortTitle: string;
  subtitle: string;
  electronCdpEligible: boolean;
  explicitExclusions: string;
  expectedCapabilities: HostCapability[];
}

export const HOST_META_MAP: Record<HostId, HostStaticMeta> = {
  codex: {
    id: 'codex',
    title: 'ChatGPT',
    shortTitle: 'ChatGPT',
    subtitle: 'ChatGPT 桌面应用',
    electronCdpEligible: true,
    explicitExclusions: '保留应用原有语言',
    expectedCapabilities: ['quota', 'ledger', 'recall', 'handoff', 'cdp_hud'],
  },
  antigravity: {
    id: 'antigravity',
    title: 'Antigravity',
    shortTitle: 'Antigravity',
    subtitle: 'Antigravity 桌面应用',
    electronCdpEligible: true,
    explicitExclusions: '检测到旧版语言补丁时暂停中文界面',
    expectedCapabilities: ['quota', 'ledger', 'recall', 'handoff', 'cdp_hud', 'cdp_i18n'],
  },
  gemini: {
    id: 'gemini',
    title: 'Gemini',
    shortTitle: 'Gemini',
    subtitle: 'Gemini 桌面应用',
    electronCdpEligible: false,
    explicitExclusions: '支持查看额度与用量',
    expectedCapabilities: ['quota', 'ledger'],
  },
  'cursor-grok': {
    id: 'cursor-grok',
    title: 'Cursor / Grok Bot',
    shortTitle: 'Cursor / Grok Bot',
    subtitle: 'Cursor 与 Grok Bot',
    electronCdpEligible: false,
    explicitExclusions: '仅后台配额与账单采集，不注入桌面会话概览或汉化',
    expectedCapabilities: ['quota', 'ledger'],
  },
};

export { maskAccountLabel } from '@omnibox/shared';

export function remainingPercent(fraction: number | null): number | null {
  return fraction === null || !Number.isFinite(fraction)
    ? null
    : Math.max(0, Math.min(100, fraction * 100));
}

export function quotaTone(fraction: number | null): 'healthy' | 'warning' | 'critical' | 'unknown' {
  const percent = remainingPercent(fraction);
  if (percent === null) return 'unknown';
  if (percent <= 10) return 'critical';
  if (percent <= 20) return 'warning';
  return 'healthy';
}

export function formatRemainingPercent(fraction: number | null): string {
  const percent = remainingPercent(fraction);
  if (percent === null) return '—';
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.round(percent)}%`;
}

export function formatResetCountdown(resetAtIso: string | null, nowMs = Date.now()): string {
  if (!resetAtIso) return '重置时间未知';
  const targetMs = Date.parse(resetAtIso);
  if (Number.isNaN(targetMs)) return '重置时间未知';
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return '已到重置时间 · 待更新';
  if (diffMs < 60_000) return '不到 1 分钟后重置';
  const totalMinutes = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  if (days > 0) return `${days} 天${hours ? ` ${hours} 小时` : ''}后重置`;
  if (hours > 0) return `${hours} 小时${mins ? ` ${mins} 分` : ''}后重置`;
  return `${mins} 分钟后重置`;
}

export function maskDiagnosticText(text: string, masked: boolean): string {
  if (!masked || !text) return text;
  return redactSensitiveText(text, {
    redactSecrets: true,
    redactPaths: true,
    redactEmails: true,
  }).text;
}

export function isRoutineRestartPromptError(message: string | null | undefined): boolean {
  if (!message) return false;
  return /如需连接应用内会话概览|纯旁路模式/.test(message);
}

export function formatServiceDisconnectReason(
  rawError: string | null | undefined,
  hadLiveData: boolean,
  masked: boolean,
): string {
  const trimmed = (rawError ?? '').trim();
  if (!trimmed) {
    return hadLiveData
      ? '本地服务连接已断开，当前显示上次读取的数据。'
      : '尚未连接本地服务，请确认 GPTBox 已打开后点击重新连接。';
  }
  if (/AbortError|timed?\s*out|超时/i.test(trimmed)) {
    return hadLiveData
      ? '连接本地服务超时，当前显示上次读取的数据，可点击重新连接。'
      : '连接本地服务超时，请点击重新连接。';
  }
  if (/HTTP\s+401|unauthorized/i.test(trimmed)) {
    return '本地连接口令已更新或不一致，请点击重新连接同步连接状态。';
  }
  if (/HTTP\s+403/i.test(trimmed)) {
    return '本地服务拒绝了当前连接请求，请点击重新连接或重新打开工作台。';
  }
  if (/HTTP\s+503|shutting down/i.test(trimmed)) {
    return '本地服务正在重启或关闭，请稍候点击重新连接。';
  }
  if (/Failed to fetch|Load failed|NetworkError|fetch failed|ECONNREFUSED/i.test(trimmed)) {
    return hadLiveData
      ? '无法连接本地服务（服务可能已停止或重启），当前显示上次读取的数据。'
      : '无法连接本地服务，请确认 GPTBox 正在运行后点击重新连接。';
  }
  const cleaned = maskDiagnosticText(trimmed.replace(/^Error:\s*/i, ''), masked);
  if (/[\u4e00-\u9fff]/.test(cleaned)) {
    return cleaned;
  }
  return hadLiveData
    ? '本地服务连接中断，当前显示上次读取的数据，请点击重新连接。'
    : '本地服务暂未就绪，请点击重新连接。';
}

export function quotaForHost(snapshot: OmniBoxStateSnapshot, host: HostId): QuotaSnapshot | undefined {
  return snapshot.quotas.find((item) => item.host === host);
}

export function pickGlanceWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const preferred: QuotaWindow['kind'][] = ['5h', 'weekly', 'daily', 'high_tier'];
  const rank = (kind: QuotaWindow['kind']) => {
    const index = preferred.indexOf(kind);
    return index < 0 ? preferred.length : index;
  };
  return [...windows].sort((a, b) => rank(a.kind) - rank(b.kind));
}

export const WINDOW_KIND_LABELS: Record<QuotaWindow['kind'], string> = {
  '5h': '5 小时',
  weekly: '每周',
  monthly: '每月',
  daily: '每日',
  high_tier: '高级模型',
  unspecified: '可用额度',
};

export function formatWindowLabel(window: Pick<QuotaWindow, 'kind' | 'label'>): string {
  const label = window.label.trim();
  const labels: Record<string, string> = {
    ...WINDOW_KIND_LABELS,
    monthly: '每月',
    'monthly spend': '每月费用额度',
    sand_trial: 'Grok 试用',
    sand_weekly: 'Grok 每周',
    '5 hours': '5 小时',
    model: '模型额度',
  };
  return labels[label.toLowerCase()] ?? (label || WINDOW_KIND_LABELS[window.kind]);
}

export function formatQuotaStatus(status: QuotaSnapshot['status']): string {
  if (status === 'ok') return '已更新';
  if (status === 'stale') return '待更新';
  if (status === 'auth_required') return '需要登录';
  if (status === 'deprecated') return '暂不支持';
  return '暂无数据';
}

export function quotaHint(quota?: QuotaSnapshot, hostState?: HostConnectionState): string {
  if (quota?.status === 'auth_required') return '请在应用中登录，然后刷新额度。';
  if (quota?.status === 'deprecated') return '此额度来源暂不可用，请到应用中查看。';
  if (quota?.status === 'stale') return '暂未更新，显示上次读取的额度。';
  if (hostState && !hostState.installed) return '安装并登录应用后，即可在这里查看额度。';
  if (hostState && !hostState.running) return '打开应用后，点击刷新查看额度。';
  if (quota?.status === 'ok' && quota.statusMessage) return '部分额度暂未更新，可稍后刷新。';
  return '暂未获取额度，请稍后刷新。';
}

export type PlanTierTone = 'pro' | 'promax' | 'plus' | 'go' | 'team' | 'pending';

export interface FormattedPlanTier {
  label: string;
  tone: PlanTierTone;
  rawCode: string | null;
}

const KNOWN_PLAN_TIERS: Record<string, { label: string; tone: PlanTierTone }> = {
  free: { label: 'Free', tone: 'pending' },
  go: { label: 'Go', tone: 'go' },
  'chatgpt go': { label: 'Go', tone: 'go' },
  plus: { label: 'Plus', tone: 'plus' },
  'chatgpt plus': { label: 'Plus', tone: 'plus' },
  prolite: { label: 'Pro 100', tone: 'pro' },
  pro_lite: { label: 'Pro 100', tone: 'pro' },
  'pro-lite': { label: 'Pro 100', tone: 'pro' },
  'pro 100': { label: 'Pro 100', tone: 'pro' },
  pro: { label: 'Pro 200', tone: 'pro' },
  'chatgpt pro': { label: 'Pro 200', tone: 'pro' },
  'pro 200': { label: 'Pro 200', tone: 'pro' },
  promax: { label: 'Pro 500', tone: 'promax' },
  pro_max: { label: 'Pro 500', tone: 'promax' },
  'pro-max': { label: 'Pro 500', tone: 'promax' },
  'pro 500': { label: 'Pro 500', tone: 'promax' },
  team: { label: 'Team', tone: 'team' },
  'chatgpt team': { label: 'Team', tone: 'team' },
  business: { label: 'Business', tone: 'team' },
  self_serve_business_prolite: { label: 'Business Pro 100', tone: 'team' },
  self_serve_business_usage_based: { label: 'Business (按量)', tone: 'team' },
  enterprise: { label: 'Enterprise', tone: 'team' },
  ent26: { label: 'Enterprise', tone: 'team' },
  enterprise_cbp_usage_based: { label: 'Enterprise (按量)', tone: 'team' },
  enterprise_cbp_automation: { label: 'Enterprise Automation', tone: 'team' },
  edu: { label: 'Edu', tone: 'team' },
  education: { label: 'Edu', tone: 'team' },
  edu_plus: { label: 'Edu Plus', tone: 'plus' },
  edu_pro: { label: 'Edu Pro', tone: 'pro' },
  sci: { label: 'Science', tone: 'team' },
  sci_plus: { label: 'Science Plus', tone: 'plus' },
  hc: { label: 'Healthcare', tone: 'team' },
  finserv: { label: 'FinServ', tone: 'team' },
  quorum: { label: 'Quorum', tone: 'team' },
};

export function formatPlanTier(rawPlan: string | null | undefined, masked = false): FormattedPlanTier {
  const trimmed = (rawPlan ?? '').trim();
  if (!trimmed) return { label: '待确认', tone: 'pending', rawCode: null };
  const mapped = KNOWN_PLAN_TIERS[trimmed.toLowerCase()];
  if (mapped) {
    return {
      label: mapped.label,
      tone: mapped.tone,
      rawCode: masked ? null : trimmed,
    };
  }
  const lower = trimmed.toLowerCase();
  const tone: PlanTierTone = lower.includes('promax')
    ? 'promax'
    : lower.includes('pro')
      ? 'pro'
      : lower.includes('plus')
        ? 'plus'
        : lower.includes('team') || lower.includes('business') || lower.includes('enterprise') || lower.includes('edu')
          ? 'team'
          : 'pro';
  return {
    label: maskDiagnosticText(trimmed, masked),
    tone,
    rawCode: masked ? null : trimmed,
  };
}
