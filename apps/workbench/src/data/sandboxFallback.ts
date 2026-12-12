import type {
  OmniBoxStateSnapshot,
  UsageLedgerRecord,
} from '@omnibox/shared';

/**
 * 生产态禁止用示例数字回填界面。
 * 后端未连接或局部接口失败时只展示空态，绝不出现 dev@omnibox.local / 74% 一类假数据。
 */
export const EMPTY_STATE_SNAPSHOT: OmniBoxStateSnapshot = {
  version: '0.1.0',
  refreshMode: 'adaptive',
  privacyMasked: false,
  updatedAtIso: new Date(0).toISOString(),
  hosts: [],
  quotas: [],
};

export const EMPTY_LEDGER_RECORDS: UsageLedgerRecord[] = [];
