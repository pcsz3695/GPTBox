# GPTBox 核心服务

桌面入口为 `src/main.ts`，只注册 Codex 适配器。主窗口、菜单栏与对话状态栏共用同一份本机账本。

## 运行边界

- `src/adapters/codex/` 负责配额、会话日志和用量明细。日常刷新不建立全文索引。
- `src/cdp-orchestrator.ts` 使用 `packages/cdp-runtime` 的 HUD，将当前面板绑定到对应会话。窗口未绑定时不读取最近会话。
- `src/storage.ts` 保留历史账本、费率锁、索引与草稿的存储结构。旧宿主记录仍可保存在数据库中，桌面统计仅展示 Codex。
- `src/adapters/antigravity/` 下的模型目录与价格表仍为历史计价及费率展示提供数据。这里已不再包含宿主采集器。
- `src/server.ts` 负责回环鉴权、事件流、设置、账本和现有检索、草稿接口。代理、计价与本地维护操作通过独立路由处理。
- `scripts/build-sidecar.mjs` 打包核心服务并内嵌 HUD。桌面端另行准备内置 Node 运行时。

## 复验

在本包目录使用 Node 22.15 及以上的 22.x 版本。

```sh
node --experimental-strip-types --test test/*.test.mjs
node --experimental-strip-types ../../poc/codex/poc_codex_readonly.mjs "$HOME/.codex"
```

PoC 在启动时固定每个文件的字节上限。第一遍写入内存账本，第二遍从零偏移重放，最后一遍使用已提交的游标。独立解析器按原始响应编号逐条求和。当所有可计量轮次都有逐响应记录时，同时比较响应数、总输入与总输出。旧格式用已知增量的测试会话验算。扫描范围为 sessions 与 archived_sessions 下的明文 JSONL，未知模型及未收录档位的金额保留为空。

桌面侧可传入 OMNIBOX_PORT、OMNIBOX_DATA_DIR 与本次启动的 64 位十六进制 OMNIBOX_ACCESS_TOKEN。独立启动时由核心生成 32 个随机字节。父进程可通过 Node IPC，或显式指定 --bootstrap-stdio 并使用私有管道，取得连接描述。后台只读取无需系统提示的凭证。

在仓库根目录运行 `npm run integrate` 可执行构建、类型检查、测试和打包检查。运行 `npm run poc` 只使用临时构造的 Codex 日志。
