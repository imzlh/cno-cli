# TODO

## 维护交接增量（2026-12-02，本轮 Node 兼容性收口）

本轮继续维护整个项目，不限转换器；按代码审查、Oracle 对照、聚焦测试和所属仓提交收口。

### 本轮提交与验证

- `cno`：`8b74c99` 修正 `dns.lookupService()` 地址类型错误，`4e39a43` 对齐 HTTP 原始 header 值校验及失败时状态不变，`b85bc60` 对齐 `SocketAddress` 参数验证、字段读取顺序、端口/flowlabel 范围及 IPv6 规范化。
- 根仓：`8095db2`、`546de20`、`021534c` 分别补 DNS、HTTP、SocketAddress 合同测试；`400bbae` 更新 `cno` gitlink。`SocketAddress` 用例覆盖 IPv4-compatible 十六进制地址 `::c000:201`，规范输出为 `::192.0.2.1`。
- 独立 setup cache 刷新后，`tests/node/net-socket-state.test.ts`、`tests/node/dns.test.ts`、`tests/node/http-client-lifecycle.test.ts` 3/3 通过；`pnpm --dir cno run type-check` 和根 `pnpm run type-check` 通过；根仓及 `cno` 的 `git diff --check` 通过。
- 初次运行 SocketAddress 新用例曾使用旧 setup cache 失败；刷新 polyfill 后复跑即通过。不要把旧 cache 下的失败当成源代码回归，也不要忽略刷新产物这一步。

### 当前状态与边界

- 根代码/测试 HEAD `400bbae`，交接文档随后单独提交；`cno` HEAD `b85bc60`。收口时根仓和 `cno` 工作树干净。其他嵌套仓按本轮状态复核，未纳入这些提交。
- 兼容性对照使用 Node v24.22.3；本轮只运行指定 Node 测试与两层 TypeScript 检查，没有 fresh native build 或全仓套件结论。
- 本轮 `decorate` 扫描未发现生产代码中的旧 `__decorate`、`__param`、`__metadata` 或 `Reflect.decorate` lowering/stub；OXC 测试中的负向断言、Stage-3 helper/诊断以及 Bun YAML 业务方法 `decorate` 都是有效用例/实现，不要按关键词机械删除。

### 后续维护

1. 维护范围继续覆盖根 CLI/Inspector、CTS、Web/Deno/Node/Bun、HTTP、circu.js/native、OXC/QUIC、测试和文档；先确认文件归属，独立验证和提交，不 blanket-stage 并行改动。
2. 继续检查 SocketAddress、DNS、HTTP 等 Node 表面与当前 Node oracle 的边缘语义；修改 polyfill 后用独立缓存运行 focused tests，并按层执行 type-check/build。
3. Decorator parser/lowering 语法测试继续归 Sucrase 与 `ext-oxc`，`tests/cts` 只保留后端选择、诊断/source-map、CJS/ESM 等集成测试；所有语义对齐仍需按 TypeScript oracle 检查求值顺序、receiver 和异常。
4. 再次暂停只在本文件顶部追加日期交接，保留历史章节；不要为清理状态而 reset、clean、覆盖或混合提交其他维护者的工作。

## 维护交接增量（2026-12-02，本轮 decorator parser 对齐）

本轮继续维护整个 `cno-cli`，不是只维护转换器；按 Sucrase → CTS → OXC → 根仓顺序收口，未运行 native rebuild 或全仓 suite。

### 本轮提交与验证

- Sucrase：`ee30328` 修复 `@super.foo?.bar` 被错误拒绝的 parser 分支；仍拒绝非法的 `@super?.foo`，新增 class/member 及 TypeScript 5.9 oracle 回归。
- CTS：`162abe1` 收录 Sucrase `ee30328`；此前 `324d3a5` 的 runtime module-key 内联已通过 CTS type-check 与 `tests/cts/import-error-code.test.ts` 20 项验证。
- OXC：`adca788` 增加相同 optional-super 接受/拒绝边界测试；当前 OXC 生产 parser 无需源修复。
- 根仓：`7c8767b` 更新 `cts` 与 `ext-oxc` gitlink。
- 验证：Sucrase `test/parser-decorators.test.mjs` 37/37；OXC `stage3_decorator_parser_` 4/4（`CARGO_BUILD_JOBS=1`、单线程）；根与 CTS `pnpm run type-check` 通过；相关仓 `git diff --check` 通过。

### 当前状态与边界

- 根及已初始化嵌套仓工作树干净；当前根 HEAD `7c8767b`，CTS `162abe1`，Sucrase `ee30328`，OXC `adca788`。现有 staged binary 未因本轮 parser/CTS 改动重建，不能据此宣称 native 或全仓 fresh suite 通过。
- `decorate` 残留扫描未发现旧 `__decorate`、`__param`、`__metadata` 或 `Reflect.decorate` 生产 lowering/stub；Stage-3 helper、诊断和测试名称均为有效实现，不要机械删除。
- Node v24.22.3 实测与当前 async spawn ENOENT `error → close(errno, null)`、`exitCode === errno` 一致，未提交此前的 null 状态候选。Bun 1.4.4 可执行 runtime 不在本机，现有 `Subprocess.killed` 修复与 focused 测试已覆盖，但没有官方 runtime differential 证据。

### 后续维护

1. 继续按嵌套仓依赖顺序逐批审查和提交；涉及 CTS、Web/Deno/CLI、native 或扩展时刷新对应产物，网络失败使用 `http://localhost:7897`。
2. Decorator 继续在 Sucrase/OXC 各自 parser/lowering 测试维护，按 TypeScript oracle 检查 evaluation order、receiver 和异常语义；`tests/cts` 保持 loader/backend 集成职责。
3. `domainToASCII` 的完整 UTS-46 parity、REPL 忙循环 SIGINT 取消、FFI 裸 closure 生命周期仍未闭合；不要以局部近似或无契约的 atomic 改动代替根因设计。
4. 再次暂停时只在本文件顶部追加日期章节，保留历史记录；禁止 reset、clean、覆盖或 blanket-stage 其他维护者改动。

## 维护交接增量（2026-12-02，本轮 Inspector/Stream 收口）

本轮继续维护整个 `cno-cli`，不是只维护转换器；所有修改按嵌套仓与根仓文件归属逐批提交，未覆盖全仓 fresh build/full suite。

### 本轮提交与验证

- `cno`：`ebd5c6a` 让 `Readable.from` 的异步迭代器清理使用单一 `open|closing|closed` 状态和共享 cleanup Promise，避免 destroy/迟到 `next()` rejection 重复调用 `throw`。
- 根仓：`6499426` 增加 listener 泄漏、pending `next()`、迟到 rejection 的 Stream 回归；`b53b275` 修复 Inspector CDP session token 失效、Debugger 单一 pending-resume owner、detach cleanup 事件抑制、同 epoch 单次 native resume，以及 Target nested command context 传递与门控。
- Stream focused：独立 setup cache 后 `tests/node/stream-advanced.test.ts` 1/1 文件通过（31 项）。CDP focused：`tests/node/cdp-protocol.test.ts` 1/1 文件通过（18 项）。根 `pnpm run type-check`、`cno` `pnpm run type-check` 与相关 `git diff --check` 均通过。

### 当前保留的并行 dirty

- `cno/src/webapi/streams.ts`：既有 TextEncoderStream/TextDecoderStream 内联赋值重构，未与本轮 Node Stream 修复混合提交。
- `cts/src/task.ts`：既有 task 路径简化，保留给其维护批次。
- 根 `src/inspector/main/hooks.ts`：既有 Inspector hooks 简化，保留给其维护批次。
- 根 `cts` gitlink 因上述嵌套 dirty 显示 `-dirty`；禁止 reset、clean 或 blanket-stage。

### 后续维护边界

1. 继续按 `circu.js`/扩展、Sucrase/OXC、`cno`/CTS、根集成的依赖顺序逐个审查和提交；网络失败使用本地代理 `http://localhost:7897`。
2. Decorator 语法与 lowering 测试继续归 `cts/deps/sucrase/test/` 与 `ext-oxc`；本轮扫描未发现旧 `__decorate`/`__param`/`__metadata`/`Reflect.decorate` 生产翻译或 stub，勿机械删除有效 Stage-3 helper、诊断和测试名称。
3. 本轮没有 native rebuild 或全仓 suite 结论；后续涉及 native、CTS、Web/Deno/CLI 或扩展时，按变更层级刷新产物并运行最窄公共面测试。

## 维护交接增量（2026-12-02，本轮收口）

本轮继续维护整个 `cno-cli`，不是只维护转换器。各仓按文件归属复核、聚焦验证后逐批提交；以下窄测试不能代表全仓完整性。

### 本轮提交

- Sucrase：`93a1ba2` 修复 Stage-3 decorator `context.access.get` 原始 primitive receiver 语义。
- CTS：`c90eb95` 收录 Sucrase gitlink；`92e2ac3` 提取同步/异步 resolver 的精确缓存读取 helper。
- OXC：`9ea7de1` 对齐同一 getter receiver 语义；移除 public `access.get` 不应有的对象预检、保留 `set`/`has` 校验，并扩展 primitive receiver runtime cases。
- cno：`4d773d1` 移除 Web Streams 重复类型断言；`890abd5` 共用 Node util 数值格式化；`889bd47` 共用 DNS lookup/service 错误规范化；`3bb4de0` 清理 HTTP Server 重复终态状态转发。
- 根仓：`9253105` 修正 TextDecoderStream 上游取消测试的时序假设；`9b2bd88` 更新 cno/cts gitlink；`fea8cf0` 更新 ext-oxc gitlink。

### 验证记录

- Sucrase decorator/parser focused 套件 401/401；OXC `cargo test decorator_ -- --nocapture` 67/67，另外 Stage-3 parser 边界测试 4/4。OXC `context.access.get` 的 primitive/object/null/undefined 语义已对齐 Sucrase，但这不代表装饰器所有语法、运行时细节完全 parity。
- 根 `pnpm run type-check`、`pnpm --dir cno run type-check`、CTS 仓 `pnpm run type-check` 通过。
- CTS `resolver-cache.test.ts` 与 `config-resolver.test.ts` 2/2 files 通过。
- 使用独立 fresh setup cache 后，`tests/node/errno-errors.test.ts`、`dns.test.ts`、`http-net-edge.test.ts`、`http-onheaders-writehead-hook.test.ts`、`worker-messageport.test.ts`、`worker-threads.test.ts`、`util.test.ts`、`inspect-parity.test.ts` 共 8 个 Node 文件全部通过；`streams-validation.test.ts` 与 `text-encoding-upstream.test.ts` 2/2 通过。
- `text-encoding-upstream.test.ts` 的 manual reader cancel 断言等待一个 event-loop task 后再检查上游 cancellation。`reader.cancel()` 不要求等待由 `pipeThrough` 启动且隐藏的 `pipeTo` 完成源取消；这是测试时序修正，没有扩大流实现的 Promise/取消承诺。
- `cmake --build build --target cno -j2` 返回 `ninja: no work to do`，不是 fresh native rebuild。本轮未运行全仓 suite；native 与跨平台行为未因此获得新验证。

### 当前仓库快照

- 根 HEAD `fea8cf0`；`cno` `3bb4de0`；`cts` `92e2ac3`；`cts/deps/sucrase` `93a1ba2`；`ext-oxc` `9ea7de1`；`http` `4409c01`；`circu.js` `0b173ff`；QuickJS `ece8644`；`ext-quic` `d1ce8ec`。收口时根仓及所有已初始化嵌套仓工作树干净。
- Stage-3 decorator 自定义 lowering 仍是 OXC/Sucrase 的生产实现；OXC parser 支持语法并不表示 OXC transformer 自带 lowering。旧 `__decorate`/`__param`/`__metadata`/`Reflect.decorate` 翻译残留扫描没有发现待删除的生产实现；测试中的 `decorate`、diagnostic 名称和 Stage-3 helper 都是有效内容，勿机械删除。
- 语法与后端转换语义测试继续分别维护在 `cts/deps/sucrase/test/` 和 `ext-oxc`；`tests/cts` 保持 loader 后端选择、诊断、source-map、CJS/ESM 的集成测试职责。

### 后续维护

1. 覆盖范围继续包含根 CLI/Inspector、CTS、Web/Deno/Node/Bun、HTTP、circu.js/native、OXC/QUIC、测试与文档；先确认 dirty 文件归属，逐仓/逐批提交，先提交嵌套仓再更新根 gitlink。
2. OXC/Sucrase 继续按 TypeScript oracle 对齐 Stage-3 parser 与 runtime 语义；每次边界测试放在对应后端，避免把表面输出相似误认为 evaluation order、receiver coercion 或异常行为一致。
3. REPL CPU busy loop 无法被 SIGINT 打断是既有未修项，尚无合适架构修复；动手前设计 libuv Unix/Windows signal integration 与 QuickJS owned evaluation/cancellation，并覆盖 await 取消及生命周期隔离。
4. 既有维护记录提过 `domainToASCII` 的 Unicode/UTS-46 Node 差异；后续应先对当前代码与 Node 版本重新验证，再评估完整 mapper、依赖及 setup/bundle 边界，不以单独 NFC/NFKC 近似补丁替代标准行为。
5. 下次暂停只在此文件顶部追加日期交接，保留本节及历史记录；不要为让状态干净而 reset、clean 或覆盖其他维护者的工作。

## 维护交接增量（2026-12-02）

本轮继续覆盖整个项目，不限于转换器。只记录已验证的分批提交；没有全仓 fresh build/full suite 结论。

### 本轮提交与验证

- `cno`：`1ec14dc` 去掉 assert comparison 成功路径的闭包分配；`e62f160` 修复共享失败 helper 泄漏到栈；`0b316a2` 精简 process report 收集，后续 `0946a51`、`433fb68`、`faec106`、`3fa5ebf` 完成 timer/crypto/stream/Request 重构。根 `3b84d61` 更新到 assert/process HEAD；后续 cno gitlink 尚待同步至 `3fa5ebf`。根 `42465cc` 加强 assert 栈测试，要求保留具名 caller 且隐藏内部 helper。`cno` type-check 与 assert 17 项通过；刷新 polyfill setup 后，根 `tests/node/assert.test.ts` 17/17、`tests/node/process.test.ts` 全部通过。process 变更经只读复核，未发现常规输入行为回归。
- `ext-oxc`：`4b176b9` 增加装饰器计算成员表达式的括号接受/无括号拒绝用例；根 `9316bba` 更新 gitlink。`cargo test stage3_decorator_parser_` 4/4 通过。
- Sucrase parser grammar 未更改；`cts/deps/sucrase/test/parser-decorators.test.mjs` 36/36 通过。
- `http`：`4409c01` 将 H1/H2 共用的 buffered body 上限移入协议模块；根 `2699760` 更新 gitlink。根 H1/H2 body-cap 测试 2 个文件、19 项通过。行为阈值未改变。
- `decorate` 残留扫描未发现旧 `__decorate`/`__param`/`__metadata` 或 `Reflect.decorate` lowering/stub。Stage-3 实现、名称、helper 和诊断属于有效实现，不要用关键词匹配机械删除。新 parser 用例只闭合两条表达式边界，不代表 OXC/Sucrase 所有语法与运行时语义已完全对齐。

### 当前状态与验证边界

- 根仓 HEAD 为 `acf1f65`（包含 Inspector network wire、CLI stdin/result-pipe、以及本节交接文档）；当前根工作树干净。已提交 `cno` HEAD 为 `1f21424`、`ext-oxc` 为 `4b176b9`、`http` 为 `4409c01`，`cts` 为 `65fca66`，Sucrase 为 `54c13f7`。本轮 cno URL 与 CTS resolver 改动均已独立提交并同步 gitlink。
- 当前根及已初始化嵌套仓工作树均干净；未提交的并行改动已由后续批次收录。根、cno 的 direct TypeScript 检查均通过；`pnpm run type-check` 包装器曾因 registry 没有可获取的 `@pnpm/linux-x64@12.18.0` 而失败，需后续检查本机 pnpm 选择/registry 配置。
- Node assert/process 与 H1/H2 测试使用 Dec 2 00:05 的 staged native binary，并刷新了 setup/polyfill；本轮没有 native rebuild，也没有全仓 full suite。直接 TypeScript 检查通过，但 pnpm wrapper 未通过。进程 report 的默认文件名/序号边界、跨平台运行仍需后续维护者补齐。
- REPL CPU 忙循环无法被 SIGINT 打断已在 PTY 复现，但未实现修复。临时 `sigaction` chain/独立 `sigwait` 会与 libuv 进程级 signal owner 争用，不是可接受的小补丁。若继续实现，先设计 libuv Unix/Windows embedder signal hook 与 QuickJS owned eval/cancellation API；跨 await 要确保取消后底层 Promise 不能恢复原 coroutine，并先补 native lifecycle/runtime 隔离测试。此项不要宣称已经支持。

### 接手顺序

1. 保持逐仓、逐批审查；当前工作树干净，下一批若出现 dirty，先确认文件归属再做 focused test、type-check 与单独提交，不要 reset、clean 或 blanket-stage。
2. `pathApi` 诊断已随 URL 重构消失，根/cno direct TypeScript 检查已通过；再用可用的本地 pnpm/registry 配置恢复 `pnpm run type-check` 命令验证，网络失败按需使用代理 `http://localhost:7897`。
3. Decorator 后续对齐放在 Sucrase 与 `ext-oxc` 各自语法/转换测试中；`tests/cts` 只覆盖后端选择、诊断/source-map、CJS/ESM 等集成契约。按 TypeScript oracle 对照 parser 和 runtime 语义，不以表面输出代替 decorator evaluation 顺序/异常语义验证。
4. 维护边界覆盖根 CLI/Inspector、CTS、Web/Deno/Node/Bun、HTTP、circu.js/native、OXC/QUIC、测试与文档。嵌套仓先提交，再更新根 gitlink；每次只提交已核实的独立批次。
5. 再次暂停时只在本文件顶部追加日期交接，保留以下历史章节。

## Claude 交接增量（2026-12-01，收口核对）

本轮维护范围仍是整个 `cno-cli`，不是只做转换器。以下是当前可复核的提交、产物和边界；不要把本节的窄测试扩展解释成全仓完成。

### 已独立提交

- 根 `45c8951`：更新 `circu.js` gitlink 至 native `c1253eff`，并加入真实 Web Worker busy `exit` listener 终止回归。
- 根 `3912a5f`：加入 TCP/pipe `net.Server.listen({ signal })` 关闭、重监听、预取消、失败绑定和参数契约回归。
- 根 `ba0a2f9`：更新 `cno` gitlink 至 `db20f2a`；随后已有维护提交 `bb5c8ed` 将该 gitlink 随 CLI completion 清理推进到 `d63a362`。需注意 `d63a362` 同时包含此前 cno 工作区已有的 fs/streams 维护改动，不能在本轮重新拆分或回滚。
- 根 `bb5c8ed`：删除 REPL completion 返回值中未消费的 `context` 状态。
- `circu.js`：`c1253eff` `fix(worker): preserve termination through exit callbacks`，仅六个 native 文件。
- `cno`：`db20f2a` `fix(net): release server listen abort listeners`；当前 cno HEAD 为 `d63a362`。

### Fresh 产物与验证

- 单一 native owner 使用 `cmake --build build --target cno -j1` 完成 fresh staged binary（2026-12-01 20:13，Debug/H2/QUIC/minify 配置）。没有并行 native 构建，也未使用 Box。
- `build/stage/cno setup` 使用独立临时 cache 成功安装 218 Node、66 Bun、24 shared 文件和 `@cnojs/http`。
- Worker：`tests/webapi/worker.test.ts --filter='terminate interrupts blocked worker execution'` 1/1；`tests/node/worker-exit-code-reporting.test.ts tests/node/worker-terminate-lifetime.test.ts` 2/2；覆盖 busy exit listener、Atomics.wait、跨 runtime isolation、退出码和自然 teardown。
- 网络：`tests/node/network-resource-cleanup.test.ts` 10/10；`tests/node/net-lifecycle-edge.test.ts` 11/11；`pnpm --dir cno run type-check` 通过。另有 Node/esbuild VM source harness：HEAD→worktree listener 数 `[1,1,2,2,3,3]`→`[1,0,1,0,1,0]`，constructor signal 从 1→0，pre-abort 只发 `close`，失败 bind 清理和非法端口保持。
- CTS：独立 cache fresh setup 后，`tests/cts/protocol-source-cache.test.ts`, `pack-layout-integrity.test.ts`, `pack-tamper-evidence.test.ts`, `pack-resolver.test.ts`, `resolver-cache.test.ts` 共 5/5 通过。第一次失败只是复用了已被另一进程清理的临时 cache，随后重新 setup 后通过。
- circu.js native：独立 `cmake --build circu.js/build --target worker_runtime_test teardown_runtime_test -j1` 与对应 CTest 2/2 通过；三态 native 测试本身不替代真实跨线程证明，真实父子 Worker 回归已在根测试覆盖。

### 仍需保留和交接

- 根当前只剩 `cts` gitlink 因嵌套 `deps/sucrase/yarn.lock` dirty 而显示 `-dirty`；该锁文件约 640 增/1083 删，禁止 reset、clean、整体提交或据此宣称 Sucrase 依赖已收口。
- 纯 decorator/parser grammar 与 lowering 测试归 `cts/deps/sucrase/test/`、`ext-oxc`；当前两端是 Stage-3 实现，不等于 legacy parameter decorator 或所有表达式上下文完全对齐。未发现旧 `decorate` 翻译残留；生产中的 `decorator/decorate` 标识属于现有实现/诊断，不要机械删除。
- 当前根 status 仅保留 `cts` gitlink 因 Sucrase lock dirty；`cno`、`circu.js` 和根已提交文件均无本轮未提交改动。不要为“干净”而 reset、clean、覆盖或混合提交。当前 `git diff --check` 通过。
- 本轮没有运行全仓 full suite；Node/Bun 完整 oracle、Windows 真实 socket、用户事件钩子抛异常和 native 真实跨线程锁路径仍是验证边界。后续按依赖顺序逐个提交，网络失败使用代理 `http://localhost:7897`。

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
