import type {
  GPTBoxStateSnapshot,
  UsageLedgerRecord,
} from '@gptbox/shared';

/**
 * 生产态禁止用示例数字回填界面。
 * 后端未连接或局部接口失败时只展示空态，不使用虚构的账号和配额。
 */
export const EMPTY_STATE_SNAPSHOT: GPTBoxStateSnapshot = {
  version: '0.1.1',
  refreshMode: 'adaptive',
  privacyMasked: false,
  updatedAtIso: new Date(0).toISOString(),
  hosts: [],
  quotas: [],
};

export const EMPTY_LEDGER_RECORDS: UsageLedgerRecord[] = [];
