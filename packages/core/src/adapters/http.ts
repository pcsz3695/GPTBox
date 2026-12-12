import { Failure } from '../contracts.ts';
import { resolveOutboundFetch } from '../proxy.ts';

export class QuotaFailure extends Failure {
  readonly scope: string;
  constructor(code: 'auth_required' | 'unavailable', scope: string) {
    super(code, code === 'auth_required' ? '需要重新登录宿主' : '配额暂时不可用');
    this.scope = scope;
  }
}

export async function vendorJSON(url: string, init: RequestInit, scope: string, transport: typeof fetch = fetch) {
  const fetchImpl = transport === fetch ? resolveOutboundFetch() : transport;
  let response: Response;
  try {
    const timeout = AbortSignal.timeout(8000);
    response = await fetchImpl(url, { ...init, redirect: 'error', signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
  } catch {
    init.signal?.throwIfAborted();
    throw new QuotaFailure('unavailable', scope);
  }
  if (!response.ok)
    throw new QuotaFailure([401, 403].includes(response.status) ? 'auth_required' : 'unavailable', scope);
  try {
    const data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data))
      throw new Error();
    return data as Record<string, any>;
  } catch {
    init.signal?.throwIfAborted();
    throw new QuotaFailure('unavailable', scope);
  }
}

export function claims(token: unknown): Record<string, any> {
  if (typeof token !== 'string')
    return {};
  try {
    return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) ?? {};
  } catch {
    return {};
  }
}
