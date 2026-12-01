# TODO

## Claude 交接（2026-12-01）

本轮交接范围是整个 `cno-cli`，不是只维护 OXC/Sucrase 转换器。继续按边界维护根 CLI/Inspector（`src/`）、CTS（`cts/`）、Web/Deno/Node/Bun 兼容层（`cno/`）、协议传输（`http/`）、QuickJS/libuv native runtime（`circu.js/`）、`ext-oxc/`、`ext-quic/`、测试和文档。纯 Sucrase/OXC parser/transform 测试放在各自后端；`tests/cts` 只保留加载、诊断、source-map、CJS/ESM 等集成契约。

### 本轮已完成

- 根仓当前为 `3fde1d2`，已分批收录 CLI/Inspector、CTS、Web API、CJS、MessagePort 和 worker termination 回归；`b17e60b` 已更新 cno/cts gitlink，native gitlink 待本节收口。
- `cno` 当前为 `a36b8ac`（含 `dc8d2ab` MessagePort、`b0c61a5` SHA-384 HMAC、`dcac642` stream cancellation）；`cts` 当前为 `04b2a80`（含 `5fb1503` Function coercion、`7c54b8f` npm alias、`04b2a80` store lookup）；`http` 为 `499c6ce`；`ext-oxc` 为 `59cd05c`；`ext-quic` 为 `d1ce8ec`。
- `circu.js` 当前为 `44392a2`，QuickJS 为 `ece8644`；worker terminate 已加入 runtime interrupt/wakeup 与静默主动终止，根回归为 `3fde1d2`。
- 已有验证记录：OXC parser 16/16、Sucrase decorator/parser 42/42（更广套件 400/400）、HTTP lifecycle 7/7、linker 2/2、CJS interop 1/1；worker 回归 1/1、主构建命令返回 no-op，随后重新链接的 `worker_runtime_test`/`teardown_runtime_test` 在主构建与独立 circu.js 构建各 2/2 通过。以上不是全仓 fresh full-suite 结论。
- 扫描未发现旧的 `decorate` 翻译残留；现有 `decorator` 文本属于实现、诊断或有效后端测试，不要机械删除。

### 当前工作树（必须保留）

- 根仓只剩本文件未提交，以及 `cts` gitlink 因嵌套依赖 dirty 而显示 `-dirty`；`cno`、`http`、`ext-oxc`、`ext-quic`、`circu.js` 当前 clean。
- `cts/deps/sucrase` 仅有 `yarn.lock`（约 1842 行变更）。它与 `test/package.json` 的 `esbuild@0.24.2`、`typescript-5.9-oracle` 等 manifest/依赖声明存在待核对差异；不得单独提交、reset 或 clean，须由 Sucrase 所有者结合 manifest 决定并重新生成。
- 本轮不使用 Box；native 构建保持单一 owner、最多 `-j2`。网络失败时使用 `http://localhost:7897`。

### 已知待闭合项

1. 本文件提交后，确认根仓和全部嵌套仓的 status、gitlink 与 dirty roll-up；`cts` 只有在 Sucrase lock 归属明确后才能收口。
2. 对 `cts`、`cno`、`http`、native 最新 HEAD 做按层 fresh build/type-check/focused runtime test；目前没有覆盖全部最新源码的 fresh full suite 证据。
3. 若继续 parser 对齐，保持 OXC/Sucrase 后端测试与 CTS 集成测试边界，不改动有效 decorator 实现或诊断文本。
4. 继续维护其他高体量模块时按功能边界逐个提交，禁止把无关 dirty 文件混入提交。

### 推荐接手顺序

1. 先读本节、`cts/AGENT.md` 和根 `AGENTS.md`，再分别检查各仓 `git status --short`、`git diff` 和 gitlink；不得 reset/clean/覆盖其他 Agent 的 dirty 文件。
2. 先处理 Sucrase/底层/native/http，再处理 `cno`/`cts`，最后更新根 gitlink 与集成测试；每批独立验证、独立提交。
3. Node/Bun/utils 改动先运行 staged binary 的 `setup`；CTS、Web/Deno/CLI/bootstrap 改动通常需重建；native/http/ext 改动需对应窄测试。不要用旧 artifact、no-op build 或历史日志宣称全套通过。
4. 每次提交前运行 `git diff --check`，提交后核对所属仓 HEAD、gitlink、产物时间和 dirty roll-up；网络失败时重试并使用代理 `7897`。
5. 再次暂停时只在本文件顶部追加新的日期章节，不覆盖历史记录。

## 当前状态（2026-11-27）

本文件只记录当前工作区的收口事项；历史审查记录不再作为当前状态依据。

### 已提交并验证

- 根仓 OXC decorators/Bun bundle 测试与锁文件：`6cf6d92`；`ext-oxc`：`471575f`。
- `circu.js` native teardown、asyncfs、streams、process 等改动：`1b98fca`。
- `ext-quic` handshake/socket cleanup 与跨 runtime class ID：`d1ce8ec`；独立 runtime-class 测试已通过。
- 根与 CTS type-check、根 CTest 15/15、Deno QUIC 集成测试通过。
- Bun CLI cache 测试（显式延长超时）及 fs errno parity 测试通过。

### 当前工作区

- 当前提交批次已收口，根仓与已初始化嵌套仓工作区干净。
- OOM fixture headroom 未通过 32/64 MB 复现，已撤回，不纳入提交。

### 提交与验证规则

1. 先提交并验证嵌套仓，再更新根仓 gitlink。
2. 只暂存所属批次；保留无关 dirty 改动，不重置、不清理、不提交生成物。
3. native 构建保持单一 owner，最多使用 `-j2`；测试结果需对应当前源码和新鲜产物。
4. 最终检查根仓及全部嵌套仓状态、`git diff --check`，确认没有遗漏未跟踪测试或混入无关文件。
