import { LOOPBACK_API_PATHS as P, type RevalueMode } from '../../shared/src/index.ts';
import { Failure } from './contracts.ts';
import { parsePricingRate, PricingFeed } from './pricing-feed.ts';
import { ProxyManager } from './proxy.ts';
import { RevalueService } from './revalue.ts';
import { setObservedModelDirectory } from './adapters/antigravity/model-catalog.ts';
import type { StorageEngine } from './storage.ts';

const proxies = new WeakMap<StorageEngine, ProxyManager>();
const feeds = new WeakMap<StorageEngine, PricingFeed>();

export function attachProxyManager(store: StorageEngine, env?: NodeJS.ProcessEnv): ProxyManager {
  let manager = proxies.get(store);
  if (!manager) {
    manager = new ProxyManager(store, env ? { env } : {});
    proxies.set(store, manager);
  }
  return manager;
}

export function pricingFeedFor(store: StorageEngine): PricingFeed {
  let feed = feeds.get(store);
  if (!feed) {
    setObservedModelDirectory(store.dataDirectory());
    feed = new PricingFeed(store);
    feeds.set(store, feed);
  }
  return feed;
}

function revalueMode(value: unknown): RevalueMode {
  if (value === 'unpriced_only' || value === 'force_all') return value;
  throw new Failure('invalid', '重估范围无效');
}

export async function handleProxyPricingRequest(store: StorageEngine, method: string, path: string, input: Record<string, unknown>): Promise<unknown> {
  const proxy = attachProxyManager(store);
  const feed = pricingFeedFor(store);
  try {
    switch (path) {
      case P.PROXY:
        if (method === 'GET') return proxy.status();
        return await proxy.setConfig({ mode: input.mode, manualUrl: input.manualUrl });
      case P.PRICING:
        return feed.sheet();
      case P.PRICING_OVERRIDE: {
        if (typeof input.model !== 'string' || !input.model.trim()) throw new Failure('invalid', '需要模型标识');
        feed.setOverride(input.model, input.clear === true ? null : parsePricingRate(input));
        return feed.sheet();
      }
      case P.PRICING_SYNC:
        return { ...(await feed.sync()), sheet: feed.sheet() };
      case P.PRICING_RESTORE:
        feed.restoreBuiltin();
        return feed.sheet();
      case P.PRICING_REVALUE_PREVIEW:
        return new RevalueService(store, feed).preview(revalueMode(input.mode));
      case P.PRICING_REVALUE_APPLY: {
        if (input.confirm !== true || typeof input.previewId !== 'string') throw new Failure('invalid', '请先预览并确认重估');
        return new RevalueService(store, feed).apply(revalueMode(input.mode), input.previewId);
      }
      case P.PRICING_REVALUE_ROLLBACK:
        return new RevalueService(store, feed).rollback();
      default:
        return undefined;
    }
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure('invalid', error instanceof Error ? error.message : '请求无效');
  }
}
