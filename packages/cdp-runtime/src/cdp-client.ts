import { EventEmitter } from 'node:events';
import { assertLoopback } from './loopback.ts';

export class StaleExecutionContextError extends Error {
  constructor() { super('隔离世界上下文已过期'); this.name = 'StaleExecutionContextError'; }
}

class CdpProtocolError extends Error {
  readonly code: number | undefined;
  constructor(code: number | undefined) {
    super(`CDP 请求失败 ${code ?? ''}`);
    this.code = code;
  }
}

export function isValidExecutionContextId(contextId: unknown): contextId is number {
  return typeof contextId === 'number' && Number.isSafeInteger(contextId) && contextId > 0;
}

export interface CdpLike {
  readonly url: string;
  connect(): Promise<void>;
  send(method: string, params?: object): Promise<any>;
  evaluate(expression: string, contextId?: number): Promise<any>;
  on(event: string, listener: (...args: any[]) => void): this;
  close(): void;
}

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

export class CdpClient extends EventEmitter implements CdpLike {
  private socket?: WebSocket;
  private cancelConnect?: () => void;
  private sequence = 0;
  private pending = new Map<number, Pending>();

  readonly url: string;
  constructor(url: string) {
    super();
    this.url = assertLoopback(url).href;
  }

  async connect(): Promise<void> {
    const socket = this.socket = new WebSocket(this.url);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.cancelConnect === abort) this.cancelConnect = undefined;
        fn();
      };
      const abort = () => done(() => {
        try { socket.close(); } catch { /* already closing */ }
        reject(new Error('CDP 连接已关闭'));
      });
      this.cancelConnect = abort;
      const timer = setTimeout(() => done(() => { socket.close(); reject(new Error('CDP 连接超时')); }), 4000);
      socket.addEventListener('open', () => done(resolve), { once: true });
      socket.addEventListener('error', () => done(() => reject(new Error('CDP 连接失败'))), { once: true });
      socket.addEventListener('close', () => done(() => reject(new Error('CDP 连接已关闭'))), { once: true });
    });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (typeof message.id === 'number') {
          const waiter = this.pending.get(message.id);
          if (!waiter) return;
          this.pending.delete(message.id);
          clearTimeout(waiter.timer);
          if (message.error) waiter.reject(new CdpProtocolError(message.error.code));
          else waiter.resolve(message.result ?? {});
        } else if (message.method) {
          this.emit(message.method, message.params ?? {});
        }
      } catch {
        this.emit('protocolWarning');
      }
    });
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.rejectAll();
      this.emit('disconnected');
    });
    socket.addEventListener('error', () => this.emit('transportWarning'));
  }

  send(method: string, params: object = {}): Promise<any> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP 连接已关闭'));
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 请求超时'));
        const socket = this.socket;
        this.socket = undefined;
        this.rejectAll();
        try { socket?.close(); } catch { /* already closed */ }
        this.emit('disconnected');
      }, 6000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket!.send(JSON.stringify({ id, method, params }));
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('CDP 发送失败'));
      }
    });
  }

  async evaluate(expression: string, contextId?: number): Promise<any> {
    const params: Record<string, unknown> = { expression, returnByValue: true, awaitPromise: true };
    if (arguments.length >= 2) {
      if (!isValidExecutionContextId(contextId)) throw new StaleExecutionContextError();
      params.contextId = contextId;
    }
    let result;
    try { result = await this.send('Runtime.evaluate', params); }
    catch (error) {
      if ((error as { code?: number }).code === -32000) throw new StaleExecutionContextError();
      throw error;
    }
    if (result.exceptionDetails) throw new Error('隔离世界求值失败');
    return result.result?.value;
  }

  private rejectAll() {
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CDP 连接已关闭'));
    }
    this.pending.clear();
  }

  close() {
    this.cancelConnect?.();
    this.rejectAll();
    try { this.socket?.close(); } catch { /* ignore */ }
    this.removeAllListeners();
  }
}
