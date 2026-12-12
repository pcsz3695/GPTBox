import { useId, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';

export type ModelBrand = 'openai' | 'google' | 'anthropic' | 'xai' | 'cursor' | 'generic';

const BRAND_LABEL: Record<ModelBrand, string> = {
  openai: 'OpenAI',
  google: 'Google',
  anthropic: 'Anthropic',
  xai: 'xAI',
  cursor: 'Cursor',
  generic: '模型',
};

/** Exact geometric 6-fold interwoven OpenAI blossom vector (24x24 viewBox). */
export const OPENAI_BLOSSOM_PATH =
  'M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08-4.778 2.758a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5Z';

/** Exact 3D isometric Box core nestled inside the OpenAI 6-petal central hexagon (24x24 viewBox). */
const GPTBOX_CUBE_TOP = 'M12.009 9.678 L14.018 10.838 L12.009 11.998 L9.999 10.838 Z';
const GPTBOX_CUBE_LEFT = 'M9.999 10.838 L12.009 11.998 L12.009 14.318 L9.999 13.158 Z';
const GPTBOX_CUBE_RIGHT = 'M14.018 10.838 L14.018 13.158 L12.009 14.318 L12.009 11.998 Z';
const GPTBOX_CUBE_SEAM =
  'M9.999 10.838 L12.009 11.998 L14.018 10.838 M12.009 11.998 L12.009 14.318';

/** GPTBox remixed brand mark: macOS squircle + emerald-to-blue GPT blossom + 3D Box core. */
export function GptBoxBrandIcon({
  size = 22,
  className,
}: {
  size?: number;
  className?: string;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const radius = Math.max(5, Math.round(size * 0.24));
  const glyph = Math.max(14, Math.round(size * 0.78));
  return (
    <span
      className={className ? `gb-brand-icon ${className}` : 'gb-brand-icon'}
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        flex: `0 0 ${size}px`,
        borderRadius: radius,
        display: 'inline-grid',
        placeItems: 'center',
        background: 'linear-gradient(180deg, #FFFFFF 0%, #F4F6FA 100%)',
        boxShadow:
          size >= 36
            ? '0 2px 8px rgba(0, 0, 0, 0.10), inset 0 0 0 0.5px rgba(0, 0, 0, 0.08)'
            : '0 1px 2.5px rgba(0, 0, 0, 0.09), inset 0 0 0 0.5px rgba(0, 0, 0, 0.08)',
      }}
    >
      <svg
        width={glyph}
        height={glyph}
        viewBox="0 0 24 24"
        fill="none"
        shapeRendering="geometricPrecision"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={`${uid}-bl`} x1="0.1" y1="0.06" x2="0.9" y2="0.94">
            <stop offset="0%" stopColor="#10B981" />
            <stop offset="48%" stopColor="#0EA5E9" />
            <stop offset="100%" stopColor="#0064DC" />
          </linearGradient>
          <linearGradient id={`${uid}-ct`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#6EE7B7" />
            <stop offset="100%" stopColor="#38BDF8" />
          </linearGradient>
          <linearGradient id={`${uid}-cl`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#0D9488" />
            <stop offset="100%" stopColor="#0F766E" />
          </linearGradient>
          <linearGradient id={`${uid}-cr`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#1D4ED8" />
            <stop offset="100%" stopColor="#1E3A8A" />
          </linearGradient>
        </defs>
        <path d={OPENAI_BLOSSOM_PATH} fill={`url(#${uid}-bl)`} />
        <path d={GPTBOX_CUBE_TOP} fill={`url(#${uid}-ct)`} />
        <path d={GPTBOX_CUBE_LEFT} fill={`url(#${uid}-cl)`} />
        <path d={GPTBOX_CUBE_RIGHT} fill={`url(#${uid}-cr)`} />
        <path
          d={GPTBOX_CUBE_SEAM}
          fill="none"
          stroke="rgba(255,255,255,0.58)"
          strokeWidth="0.32"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

/** Match a model id, then the host, to a provider mark. */
export function modelBrand(model?: string, host?: string): ModelBrand {
  const name = (model ?? '').toLowerCase();
  if (/gpt|openai|\bo[134](?:\b|[-.])|codex|chatgpt/.test(name)) return 'openai';
  if (/claude|anthropic/.test(name)) return 'anthropic';
  if (/grok|xai|x\.ai/.test(name)) return 'xai';
  if (/cursor/.test(name)) return 'cursor';
  if (/gemini|argon|carbon|google|bard|gemma/.test(name)) return 'google';
  if (host === 'codex') return 'openai';
  if (host === 'gemini' || host === 'antigravity') return 'google';
  if (host === 'cursor-grok') return 'cursor';
  return 'generic';
}

function IconSvg({ brand, size }: { brand: ModelBrand; size: number }) {
  if (brand === 'openai') {
    const glyphSize = Math.max(11, Math.round(size * 0.72));
    return (
      <svg
        width={glyphSize}
        height={glyphSize}
        viewBox="0 0 24 24"
        fill="none"
        shapeRendering="geometricPrecision"
        aria-hidden="true"
      >
        <path fill="currentColor" d={OPENAI_BLOSSOM_PATH} />
      </svg>
    );
  }
  const common = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true as const };
  if (brand === 'google') {
    return (
      <svg {...common}>
        <path fill="#4285F4" d="M8 2.2a5.8 5.8 0 0 1 5.1 3H8.2V7h3.6A5.8 5.8 0 0 1 8 13.8 5.8 5.8 0 0 1 2.2 8 5.8 5.8 0 0 1 8 2.2Z" />
        <path fill="#EA4335" d="M3.4 5.1A5.8 5.8 0 0 1 8 2.2v3.2A2.6 2.6 0 0 0 5.5 6.3L3.4 5.1Z" />
        <path fill="#FBBC05" d="M3.4 10.9 5.5 9.7A2.6 2.6 0 0 0 8 10.6v3.2a5.8 5.8 0 0 1-4.6-2.9Z" />
        <path fill="#34A853" d="M13.1 8.2H8.2V10.6c.7 0 1.3-.2 1.8-.6l1.7 1.3a5.8 5.8 0 0 0 1.4-3.1Z" />
      </svg>
    );
  }
  if (brand === 'anthropic') {
    return (
      <svg {...common}>
        <path fill="currentColor" d="M8.9 1.4 14.6 14h-2.1L11.3 11H4.7L3.5 14H1.4L7.1 1.4h1.8Zm-3.4 7.8h4.9L8 4.2 5.5 9.2Z" />
      </svg>
    );
  }
  if (brand === 'xai') {
    return (
      <svg {...common}>
        <path fill="currentColor" d="M2.2 2.4h2.3L8 6.9l3.5-4.5h2.3L9.2 8.2l4.8 5.4h-2.3L8 9.5l-3.7 4.1H2L6.8 8.2 2.2 2.4Z" />
      </svg>
    );
  }
  if (brand === 'cursor') {
    return (
      <svg {...common}>
        <path fill="currentColor" d="M3.1 1.6 13.2 7.1c.7.4.6 1.4-.2 1.6l-4.2 1.1-1.6 4.1c-.3.8-1.4.7-1.6-.1L3.1 1.6Z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5 8h6M8 5v6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function ModelProviderIcon({
  model,
  host,
  size = 18,
}: {
  model?: string;
  host?: string;
  size?: number;
}) {
  const brand = modelBrand(model, host);
  const badgeStyle: CSSProperties =
    brand === 'openai'
      ? {
          width: size,
          height: size,
          borderRadius: Math.max(4, Math.round(size * 0.3)),
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: '0 0 auto',
          background: 'var(--gb-openai-badge-bg, rgba(29, 29, 31, 0.065))',
          boxShadow: 'inset 0 0 0 0.5px var(--gb-openai-badge-border, rgba(29, 29, 31, 0.11))',
          color: 'var(--gb-text, var(--text-primary, #1D1D1F))',
        }
      : {
          width: size,
          height: size,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          flex: '0 0 auto',
          color: 'var(--gb-text, var(--text-primary, #1D1D1F))',
        };

  return (
    <span
      className={`gb-model-icon brand-${brand}`}
      role="img"
      aria-label={BRAND_LABEL[brand]}
      style={badgeStyle}
    >
      <IconSvg brand={brand} size={size} />
    </span>
  );
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path when the clipboard is locked.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function CopyModelIdButton({
  modelId,
  masked = false,
  host,
  children,
  style,
}: {
  modelId: string;
  masked?: boolean;
  host?: string;
  children?: ReactNode;
  style?: CSSProperties;
}) {
  const [copied, setCopied] = useState(false);
  const visible = masked ? '•••' : modelId;
  return (
    <button
      type="button"
      className="gb-copy-model"
      title={masked ? '复制完整模型 ID' : modelId}
      aria-label={masked ? '复制完整模型 ID' : `复制完整模型 ID ${modelId}`}
      style={{
        appearance: 'none',
        border: 'none',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
        maxWidth: '100%',
        padding: 0,
        cursor: 'pointer',
        textAlign: 'left',
        ...style,
      }}
      onClick={() => {
        void copyText(modelId).then((ok) => {
          if (!ok) return;
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      <ModelProviderIcon model={modelId} host={host} size={18} />
      {children ?? (
        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{visible}</strong>
      )}
      {copied && <em className="gb-copied" role="status" style={{ fontStyle: 'normal', color: '#16834b', fontSize: 11, flex: '0 0 auto' }}>已复制</em>}
    </button>
  );
}
