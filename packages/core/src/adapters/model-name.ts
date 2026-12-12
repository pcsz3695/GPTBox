import prices from './codex/prices.json' with { type: 'json' };

// GravityBox model-identity/pricing spelling rules. Match a complete audited
// suffix, never an arbitrary model prefix (e.g. -custom, -fast or -experimental).
const effort = 'extra-high|extra-low|extrahigh|extralow|x-high|x-low|xhigh|xlow|extra|high|medium|low|minimal|max|thinking';
const variant = new RegExp(`^(?:tiered(?:-(?:${effort}|latest|preview|trial))?|(?:${effort}|latest|preview|trial|\\d{8}|\\d{4}-\\d{2}-\\d{2}|\\d{3}))(?:-thinking)?(?:-(?:\\d{8}|\\d{4}-\\d{2}-\\d{2}|\\d{2}-\\d{2}))?$`);
const keys = Object.keys(prices.models).sort((a, b) => b.length - a.length);

/** Normalize only documented naming variants; unknown model families remain unpriced. */
export function billingModelName(model: unknown): string {
  if (typeof model !== 'string' || !model.trim()) return 'unknown';
  const name = model.trim().toLowerCase()
    .replace(/^(?:projects\/[^/]+\/locations\/[^/]+\/)?(?:publishers\/[^/]+\/)?models\//, '')
    .replace(/^(?:vertex_ai|google|anthropic|openai|xai)\//, '')
    .replace(/^models\//, '')
    .replace(/:(?:predict|generatecontent|streamgeneratecontent)$/, '')
    .replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '')
    .replace(/^claude-(opus|sonnet|haiku)-3\.([57])\b/, 'claude-3-$2-$1')
    .replace(/^claude-(3)[.-]([57])-(sonnet|haiku)/, 'claude-$1-$2-$3')
    .replace(/^claude-([4-9](?:[.-]\d+)?)-(opus|sonnet|haiku)(?=-|$)/, 'claude-$2-$1')
    .replace(/^(claude-(?:sonnet|opus|haiku)-\d+)\.(\d+)(?=-|$)/, '$1-$2');
  for (const key of keys) {
    if (name === key || (name.startsWith(key + '-') && variant.test(name.slice(key.length + 1)))) return key;
  }
  return name || 'unknown';
}

/** Human-readable labels retain model variants; display cleanup never grants a price. */
export function shortModelName(model: unknown): string {
  if (typeof model !== 'string' || !model.trim()) return '';
  const name = billingModelName(model).replace(/-tiered$/, '');
  const title = (text: string) => text.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  const claude = name.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?(.*)$/);
  if (claude) return `Claude ${title(claude[1])} ${claude[2]}${claude[3] ? '.' + claude[3] : ''}${claude[4] ? ' ' + title(claude[4].slice(1)) : ''}`;
  const legacy = name.match(/^claude-3-([57])-(sonnet|haiku)(.*)$/);
  if (legacy) return `Claude 3.${legacy[1]} ${title(legacy[2])}${legacy[3] ? ' ' + title(legacy[3].slice(1)) : ''}`;
  if (name.startsWith('gpt-')) return 'GPT-' + title(name.slice(4));
  if (name.startsWith('gemini-')) return 'Gemini ' + title(name.slice(7));
  if (name.startsWith('grok-')) return 'Grok ' + title(name.slice(5));
  return model.trim();
}
