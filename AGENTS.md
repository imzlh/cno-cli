# AGENTS.md - cno-cli Project Guide for AI Agents

This file is the compact maintainer context for this repository. It describes
the architecture, ownership boundaries, important invariants, and normal
validation workflow. Detailed compatibility results and historical debugging
notes belong in `docs/` or regression tests.

# Repository Guidance Before You Start

- Order implementation as imports, native/runtime bindings, then feature logic.
- Prefer native APIs and low-cost engine primitives over higher-cost wrappers when equivalent.
- Add abstractions only to remove meaningful duplication; avoid one-line pass-through functions.
- Prefer numeric enums for internal states and operations over string enums.
- Keep comments brief and limited to non-obvious behavior. Tests should exercise important behavior, not API existence or one-test-per-fix churn.
- Fix root causes and restructure when needed; avoid layering patches that degrade the design.
- Focus Deno compatibility on libraries and observable runtime behavior. Keep development tools such as type checking, formatting, and linting outside the runtime CLI.

## Project Overview

`cno-cli` is a Deno-compatible TypeScript runtime with a growing Node.js
compatibility layer. The user-facing product is the native `cno` binary, built
from several projects in this checkout.

```
┌─────────────────────────────────────────────────────────────────┐
│                      cno-cli (CLI Entry)                        │
│   src/main.ts → CLI parse → dispatch to run/eval/repl/test      │
└─────────────────────────────────────────────────────────────────┘
                              │
        ┌─────────────────────┼─────────────────────┐
        ▼                     ▼                     ▼
┌───────────────┐   ┌─────────────────┐   ┌─────────────────┐
│      cts      │   │       cno       │   │  @cnojs/http    │
│  TS Loader    │   │  Polyfill Layer │   │  HTTP Protocol  │
└───────────────┘   └─────────────────┘   └─────────────────┘
        │                     │                     │
        └─────────────────────┼─────────────────────┘
                              ▼
                    ┌───────────────────┐
                    │     circu.js      │
                    │  Core Runtime     │
                    │ (QuickJS+libuv)   │
                    └───────────────────┘

CDP Inspector (Chrome DevTools Protocol):
┌─────────────────────────────────────────────────────────────────┐
│  DevTools (browser) ──WebSocket──▶ worker/server.ts             │
│     ◀── CDP ──▶ domains/*  ◀──RPC──▶ transport/*  ◀──▶ native  │
└─────────────────────────────────────────────────────────────────┘
```


| Directory | Responsibility |
| --- | --- |
| `src/` | CLI parsing, command dispatch, inspector, setup/cache/test/task workflows |
| `cts/` | Embeddable module loader, unified compilation, graph, resolution state, artifacts and pack reading |
| `cno/` | Web API, Deno API, Node builtin and CNO-specific polyfills |
| `circu.js/` | QuickJS/libuv host, native modules, workers, bytecode compiler and C APIs |
| `http/` | `@cnojs/http`, low-level HTTP/TCP/TLS protocol helpers |
| `ext-oxc/` | Optional native OXC transform and import scanner |
| `ext-quic/` | Optional QUIC support |
| `tests/` | Compatibility and runtime regression tests |
| `scripts/` | Bundling, packaging and development helpers |
| `docs/` | Maintainer documentation for specific subsystems |

The normal execution path is:

```text
src/main.ts
  -> src/commands/run.ts
  -> src/kernel.ts -> src/loader/application.ts
  -> cts/src/runtime/v4.ts
  -> cts/src/load/          resolution + source providers
  -> cts/src/compile/       unified modules + payload adapters
  -> cts/src/graph/         transactional native link/evaluation
  -> circu.js              QuickJS module API
```

`src/main.ts` bootstraps `cno/src/main.ts` before dispatching user code. The
polyfill bootstrap installs Web APIs, Deno APIs, CNO APIs, and Node globals in
that order. `process` and `Buffer` are lazy global getters backed by the Node
bridge.

## Bun Compatibility

Bun compatibility follows the Node polyfill model and is not part of the
ordinary CLI implementation blob.

```text
src/main.ts
  -> cno/src/main.ts
  -> cno/src/bun/_internal/inject.ts   tiny lazy globalThis.Bun getter

bun / bun:sqlite
  -> CTS reserved builtin resolution
  -> <cacheDir>/bun/{index,sqlite/index}.ts
```

- Only `cno/src/bun/_internal/inject.ts` may enter the main bundle. Everything
  else under `cno/src/bun/` is installed as source by `cno setup`. Ordinary
  Deno/CNO startup must not read or evaluate the Bun implementation.
- `bun` and the complete case-insensitive `bun:*` family are reserved before
  import maps, lockfiles, packs, npm, or network resolution. Safe `bun:x`
  identities map first to `<cacheDir>/bun/x.ts`, then to
  `<cacheDir>/bun/x/index.ts`; missing names fail closed.
- Preserve native Bun module identity: default ESM import and `require('bun')`
  are `globalThis.Bun`, while the public module namespace has no own `default`
  property and exposes the enumerable Bun object keys as named exports.
- Packs record canonical Bun edges but never embed Bun source. Relocated packs
  load setup-managed source from the current cache, including in workers.
- Extend Bun APIs under `cno/src/bun/`; keep CTS changes limited to resolution,
  loading, module identity, packs, and narrow bridge facilities. Do not put Bun
  implementations in the Node builtin registry or add the `bun` export condition
  globally for Node/Deno resolution.
- Use Bun 1.4.4 as the behavioral and typing baseline. A declaration in
  `bun-types` is not evidence that an API is supported; add differential or
  focused runtime tests and document partial behavior.
- Bun work does not justify a libuv fork or unrelated `circu.js` changes. Reuse
  existing Web, Deno, Node, CTS, and native primitives unless a separately
  demonstrated host bug requires a lower-layer change.

When validating Bun boundary or loader changes, rebuild the staged executable
and select the relevant checks below within the requested validation scope:

```bash
cmake --build build --target cno -j2
build/stage/cno test tests/bun/*.test.ts --concurrency=1
node --test tests/bun/*-unit.test.mjs tests/bun/lazy-global-unit.test.mjs \
  tests/cts/bun-payload-boundary.test.mjs
pnpm run type-check
pnpm --dir cts run type-check
```

When bundle/pack validation is in scope, include the boundary test: API coverage
does not establish that Bun source stayed out of the main blob and packs.

## Working Rules

### Native Modules And Imports

- Order each module as imports, native `import.meta.use()` bindings, then the
  implementation.
- Use `import.meta.use('module')` for circu.js native modules. It is a runtime
  primitive, not a normal JavaScript import.
- Avoid unnecessary type casts around native module values. Read the matching
  declaration in `circu.js/types/` first and narrow values properly.
- `os.getenv()` throws when a variable is absent; catch that case when absence
  is expected.
- Prefer native primitives and the cheapest API with the required semantics.
  For UTF-8, prefer `engine.encodeString`/`engine.decodeString` over native
  `text.Encoder`/`text.Decoder`, and those over global Web encoders. Use the
  engine's UTF-16 helpers where available and appropriate.
- Avoid adding global state when a native module or an explicitly owned runtime
  object can carry the state.

### Ownership Boundaries

- `cts/` owns module loading mechanics. It must not become a Web, Deno, or Node
  compatibility implementation.
- `src/loader/` owns application composition, dependency installation, cache,
  lifecycle scripts, and pack construction; `src/tasks/` owns task execution
  and shell/bin handling. These workflows must not move back into CTS.
- Node builtin implementations live under `cno/src/node/`. Node modules should
  not reach into unrelated `cno` layers; shared native functionality should be
  obtained through `import.meta.use()`.
- Web API objects such as `Request`, `Response`, `Headers`, and `URL` belong in
  `cno/`, not in the low-level `http/` protocol package.
- `circu.js/` owns QuickJS, libuv, native module behavior, and native resource
  lifetimes. When a native API changes, update `circu.js/types/` too.
- `V4Runtime` owns its graph and engine-hook lease. Installing another runtime
  replaces the active hooks; disposing the old runtime must not detach the
  replacement or close process-owned connection pools.
- Cross-realm coordination — lifecycle events, shared bridges, exit-status
  requests — goes through existing evbus channels, not through new `globalThis`
  slots or `engine.onEvent()`-style single-slot setters.

### Module Semantics

- JavaScript and TypeScript use one strict QuickJS module pipeline. Do not
  classify modules as CJS/ESM, add a format bit, or restore wrapper execution.
  Extensions select source language; request operations and package conditions
  select resolution targets, not execution formats.
- Preserve canonical module identity. `specPath` is the resolver identity;
  `localPath` is the readable source/cache path and is not always derivable
  from it.
- Lexical `module.exports` reads the initial exports proxy or its exact
  replacement. After evaluation, `require()` returns the open namespace when
  there was no replacement, otherwise the exact replacement value. Replacing
  the result never overwrites static export cells or retargets `exports`.
- Runtime-created names appear in the source namespace and explicit named
  forwards, but do not propagate through `export *`. Static exports win name
  conflicts. Preserve native live-cell and namespace identity.
- Synchronous `require()` never drives an event loop or re-enters a module
  body. An unresolved top-level-await graph throws `ERR_REQUIRE_ASYNC_MODULE`;
  ordinary synchronous cycles may observe an initialized result slot.
- Treat lock data as authoritative resolved state. Do not add ad-hoc source
  verification to compensate for a lock entry unless the owning contract is
  deliberately changing.

### Editing Style

Code quality takes priority over patch size. Refactor or replace an unsuitable
architecture rather than accumulating workarounds; keep unrelated code intact.
Keep comments brief and limited to non-obvious invariants.

Use meaningful abstractions and existing helpers, but avoid layers of trivial
one-line forwarding functions. Preserve error shapes and cleanup paths.
Generated binaries, caches, lock changes, and unrelated worktree edits should
not be included in a focused source change.

Maintainer-facing handoff and TODO documentation must be written in English.
Keep code comments and user-facing strings in their established local language
unless the owning subsystem or an explicit task requires otherwise.

Do not add documentation, comment essays, or memory entries for each bug fix.
Use a concise commit message to explain the change. Include requested handoff
and TODO updates with related maintenance changes unless the user explicitly
asks for a separate documentation commit.

## circu.js: Native Runtime

**Location:** `circu.js/`
**Language:** C plus TypeScript declarations
**Role:** QuickJS engine, libuv event loop, native I/O and runtime services.

circu.js provides the host APIs consumed through `import.meta.use()`. The
main groups are:

| Group | Native modules |
| --- | --- |
| Runtime | `engine`, `os`, `process`, `worker`, `timers`, `signals` |
| Files and data | `fs`, `asyncfs`, `fswatch`, `streams`, `sqlite3`, `xml`, `jsonc`, `bjson` |
| Network | `http`, `curl`, `dns`, `ssl`, `udp`, `socket`, `debug` |
| Encoding and crypto | `text`, `crypto`, `zlib`, `brotli`, `algorithm` |
| Integration | `ffi`, `nodeapi`, `win32`, `sourcemap`, `wasm`, `console` |

Important files:

```text
circu.js/src/modules.c       native module registration
circu.js/src/mod_*.c         individual native modules
circu.js/src/worker*.c        worker and message-pipe behavior
circu.js/src/mod_engine.c     engine hooks and module integration
circu.js/types/*.d.ts         TypeScript declarations
circu.js/CMakeLists.txt       native build targets
```

The native build produces the runtime executable (`cjs`/`cno` integration),
the bytecode compiler (`cjsc`), and libraries used by extensions. Native code
is higher risk than TypeScript code: check callback ownership, C argument
counts, JS value lifetimes, worker teardown, and allocator pairing.

### Native Safety Rules

- A `JS_CFUNC*_DEF` callback must never read an argument beyond its declared
  `length`; validate `argc` before indexing `argv`.
- Do not retain raw pointers returned from JS buffers across calls that can
  invoke user code or trigger ArrayBuffer detachment. Copy or finish the native
  operation before such calls.
- Property access, conversion, calls, iteration, and user callbacks can run JS
  and invalidate native assumptions. Capture stable values before re-entry.
- One-time shared initialization belongs behind `uv_once`; mutable per-thread
  state must not be a plain process-global without synchronization.
- Make `uv_close`/finalizer paths idempotent and keep explicit worker
  exited/joined state. A null runtime pointer alone does not prove teardown is
  complete.
- Match every native allocation and free to the allocator that owns it. Do not
  mix QuickJS/circu.js, system, mimalloc, and extension allocators casually.
- Parser loops handling untrusted input must always advance or terminate on
  malformed input; a `break` that leaves the cursor unchanged can spin forever.
- Preserve host symbols needed by Node N-API addons while keeping `Deno.dlopen`
  libraries isolated where the platform loader requires it.

## cts: TypeScript Loader

**Location:** `cts/`
**Role:** An embeddable loader and module graph, targeting version `4.0.0`.
The standalone `cts/main.ts` runs entries or inline source; cno-cli owns project
workflows and compatibility APIs. See `docs/cts-v4.md` for the semantic contract.

### Key Files And Directories

| Path | Responsibility |
| --- | --- |
| `cts/src/api/index.ts` | Public loader, source-provider and graph API |
| `cts/src/runtime/v4.ts` | `V4Runtime`, entry identity, import.meta and disposal |
| `cts/src/runtime/standalone.ts` | Resolver-backed loader composition |
| `cts/src/runtime/hooks-v4.ts` | Engine resolve/load/dynamic-import hook lease |
| `cts/src/model/`, `graph/` | Numeric payload/state enums, records, transactions and evaluation |
| `cts/src/load/`, `extensions/` | Source locations, providers, hook adapter and scoped registrations |
| `cts/src/compile/unified.ts`, `hosts.ts` | One module compiler and private lexical host bindings |
| `cts/src/compile/wasm-*` | WASM payload adaptation and native instance handling |
| `cts/src/resolve/` | Protocol/package resolution and canonical identity |
| `cts/src/source/` | OXC/Sucrase transforms, source maps and compiled artifacts |
| `cts/src/lock.ts` | SQLite resolution state |
| `cts/src/pack/` | JSPACK format, integrity checks, identity and lazy reader/session |
| `src/loader/application.ts` | cno composition, Node bridge, diagnostics and ownership |
| `src/loader/cache-workflow.ts`, `dependencies.ts` | Dependency scan, installation and artifact preparation |
| `src/loader/lifecycle*.ts` | Application-owned install-script planning and execution |
| `src/loader/pack-writer.ts` | Resolved graph capture and container construction |
| `src/tasks/` | Tasks, shell syntax and package binary execution |

### Resolution And Execution

`specPath` is canonical identity; `localPath` is source access and must not be
substituted for it. Numeric `PayloadKind` distinguishes JavaScript, JSON, WASM,
text and bytes. `ModuleOperation` distinguishes static import, dynamic import
and require edges. Conditions, attributes, occurrence order and resolution
policy remain request metadata; repeated specifiers must not lose their edges.

`ResolverSourceLoader` combines the resolver, synchronous Node hooks and scoped
extensions. Builtin protocols stay reserved. A source payload view retains its
own identity, language and parent context. Inspection must not overwrite an
execution request's cached resolution.

`UnifiedCompiler` scans/transforms source and stages a graph transaction. Bind
hosts, payload values, import.meta and static dependency slots before commit.
Rollback must remove every staged record/native module without disturbing
already published dependencies. Async providers are prefetched for async
entry/import paths; a synchronous path must reject an async-only provider.

Artifact preparation stages and rolls back without publishing the graph or
freezing `import.meta.main`. No CJS wrapper, separate module cache, or parse
worker execution tree belongs in this pipeline.

### Cache And Ownership

The SQLite lock records authoritative resolution state, not source freshness
or the complete package-manager model.

| Operation | Lock behavior |
| --- | --- |
| `cno cache` | scans dependencies and persists `cts.lock` |
| `run`, `eval`, `repl`, `test` | read existing lock or use read-only/in-memory state |
| `--no-lock` | memory-only resolution |
| `--frozen` | reject resolution not already represented in lock state |

Persistent artifacts require a source digest, canonical identity, payload and
language, compiler/transform revision, host-binding contract and native ABI.
Restore source maps with artifacts. A mismatch is a miss; a failed restore
invalidates that artifact and retries from source. Disabling cache skips
persistent artifact access. Hook/extension changes must not reuse a key that
assumes unchanged source or transforms; process-local epochs are not disk keys.

`CacheWorkflow` owns scans, lifecycle reruns and `node_modules` materialization
using the resolved install graph. Keep the flat npm store cache-owned at
`<cacheDir>/npm/<name>@<version>/`; normal mode creates no project tree, soft
mode links it, and hard mode hard-links with copy fallback.

Application cleanup releases owned resources once on success or failure. A
disposed runtime rejects further loading and cannot detach replacement hooks.
Entry evaluation finishing is not disposal: timers and later imports may still
need the runtime. Process exit owns shared pools and global cache cleanup.

### Packed Modules

`src/loader/pack-writer.ts` constructs JSPACK v5; CTS owns format validation and
lazy reading. Retain source, payload/language and typed occurrence edges;
optional artifacts are accelerators. A missing edge fails inside the pack,
without falling through to files, npm, network or newly installed hooks. Old
container versions and malformed ranges/digests are rejected. Loading keeps
views over one mapped container rather than extracting all modules to disk.

## cno: Compatibility Layer

**Location:** `cno/`
**Role:** Install the APIs users expect from Web, Deno, Node, and CNO.

Bootstrap order in `cno/src/main.ts`:

```text
cno/src/webapi/index.ts
  -> cno/src/deno/index.ts
  -> cno/src/cno/index.ts
  -> cno/src/node/_internal/inject.ts
  -> cno/src/bun/_internal/inject.ts
```

### Directory Map

| Path | Surface |
| --- | --- |
| `cno/src/webapi/` | events, URL, text, blobs, streams, fetch, WebSocket, crypto, performance, WebAssembly |
| `cno/src/webapi/fetch/` | Web fetch/request/response/header implementation |
| `cno/src/deno/` | Deno permissions, filesystem, stdio, network, process, HTTP, serve, FFI, KV, QUIC |
| `cno/src/node/<name>/` | Node builtin modules such as `fs`, `net`, `http`, `crypto`, `stream`, `vm`, `wasi`, `zlib` |
| `cno/src/node/_internal/` | shared Node internals, errors, buffers, HTTP helpers, clone and network utilities |
| `cno/src/cno/` | runtime-specific engine, PTY, SSL, compression and llhttp helpers |
| `cno/src/type/` | runtime and compatibility declarations |

Most Node modules follow this shape:

```text
cno/src/node/<name>/mod.ts    exports and native-facing module object
cno/src/node/<name>/index.ts  public polyfill entry
```

Node modules must stay within the Node layer unless a shared boundary is
intentional and documented. Use shared internal helpers when several Node
modules need identical semantics, but do not duplicate native resource logic.

`cno setup` copies/refreshes `cno/src/node/`, `cno/src/bun/`, and their shared
`cno/src/utils/` sources into the cache used by the staged binary. This is why a
Node/Bun-only edit can usually be tested with `setup`, while Web API, Deno,
bootstrap, and CLI edits normally require a rebuild.

## evbus: Runtime Event Bus

`import.meta.use('evbus')` (`circu.js/src/mod_evbus.c`, declared in
`circu.js/types/evbus.d.ts`) is the runtime-scoped pub/sub and shared value
registry. All realms of one QuickJS runtime share one bus; each worker has its
own. Entries are retained, not cloned, and belong to the realm that published or
subscribed; a finalized sandbox removes its own entries. It is a coordination
channel, not an isolation boundary.

**Value channels** are the only sanctioned cross-submodule wiring. Never add a
`globalThis`/Symbol-slot alternative, and never piggyback state on a native
module object. Consumers declare the matching string constants on their side;
only a missing *value* is graceful, a missing bus is a broken install.

| Namespace | Key | Publisher → Consumer |
| --- | --- | --- |
| `cno.runtime` | `requestExitCode` | CLI exit-status hook → cts diagnostics |
| `cno.runtime` | `mainScript` | CLI entry URL → `Deno.mainModule`, `Bun.main` |
| `cno.runtime` | `workerRuntimeConfig` | CLI resolved config → nested workers |
| `cno.runtime` | `blobUrlResolver` | CLI → cts `blob:` protocol |
| `cno.runtime` | `applyLocation` | webapi location → CLI `--location` re-apply |
| `cno.inspector` | `bridge` / `networkHooks` | CLI inspector → node `inspector`, node network debug |
| `cno.inspector` | `requestSequence` | Canonical Web bootstrap → shared network request identities across module copies |
| `cno.node` | `httpInternals` | bootstrap → node `http.Server` binding |
| `cno.events` | `eventTargetInspection` | canonical Web bootstrap → Web target registration and Node listener snapshots |
| `cno.http` | `createBunHttpClient` | Deno HTTP bootstrap → `Bun.fetch` proxy and TLS configuration |
| `cno.http` | `stopBunServer` | Deno server adapter → `Bun.serve` drain and force-close controls |
| `cno.bun` | `fileBodyStream` | BunFile → Web Request/Response borrowed-descriptor body ownership |
| `cno.wasm` | `nativeBindings` | WebAssembly ↔ CTS native extern identities and function wrappers |
| `cno.args` | `surface` / `refresh` | cts args state ↔ node `process` argv |
| `cts.internal` | `bridge`, event `bridge-ready` | cts → cno module interop |

`Symbol.for` slots that remain are protocol symbols (`nodejs.util.inspect.custom`,
`cno.blob.bytes`) or within-submodule copy dedup (process emitter singleton,
`cno.engine.eventMux.v1` facade) — not channels.

**Runtime events.** Native code publishes lifecycle events through
`tjs__dispatch_event()` onto the reserved `core`/`event` channel as a
frame `{ name, data, context }`. `context` is one shared object per dispatch
(`handled`, `dispatched`, `rejectionEmitted`); receivers coordinate through it,
never through module flags. Dispatch order is priority descending, then
registration order; the last explicit boolean return wins, except
`BEFORE_UNLOAD` where `true` is sticky. Polarity is per event and not uniform:
`JOB_EXCEPTION` defaults `true` (handled/keep running), `UNHANDLED_REJECTION`
defaults `false` (handled/do not abort); receivers without an opinion return
`undefined`. Listener errors are isolated except on `BEFORE_UNLOAD`/`BEFORE_EXIT`,
where they propagate into native teardown. Register receivers through
`installEventReceiver(role, fn, priority)` in `cts/src/runtime/event-mux.ts`,
which owns same-role replacement; the priority bands are webapi 100, node
process 50, diagnostics 0, fallback −100.

**Sandbox realms** (`engine.Sandbox`) expose only BaseObjects + Eval — no `Set`,
`Map`, `JSON`, `RegExp`. Anything evaluable inside a sandbox, including shared
bridge method implementations, must not use missing intrinsics;
`tests/cts/evbus-module-bridge-native.test.mjs` enforces this.

Test lanes: `tests/cts/evbus-exit-code.test.mjs`, `evbus-module-bridge.test.mjs`,
and `event-mux-realms.test.mjs` are node-hosted (`node --test`) and carry the
header `// @cno-host: false`. The `.mjs` suffix is outside recursive `cno test`
discovery today; the marker records the lane and protects against future
discovery changes. Passing one explicitly still runs it, which is useful when
debugging host gaps. `evbus-module-bridge-native.test.mjs` runs the real binary
and must pass in both lanes.

## HTTP And Protocol Layer

`http/` is `@cnojs/http`, a low-level protocol library used by the compatibility
layer. It owns HTTP/1 parsing, HTTP/2 integration where enabled, TCP/TLS socket
helpers, request/response framing, and protocol-specific errors.

Keep these boundaries clear:

- raw protocol and transport state belongs in `http/`;
- Web `Request`/`Response`/`Headers` and fetch semantics belong in `cno/`;
- Node `http`, `https`, `net`, `tls`, and server compatibility belongs under
  `cno/src/node/`;
- native HTTP parser/TLS/socket primitives belong in `circu.js/`.

Changes crossing these layers need tests at the public surface, not only a
unit test of the lowest helper. Be careful with stream backpressure, request
body ownership, header limits, TLS write serialization, and close/error event
ordering.

## CLI

`src/main.ts` is the entry point. It bootstraps polyfills, parses arguments,
registers extensions, dispatches commands, and installs process cleanup.

| Command | Owner | Purpose |
| --- | --- | --- |
| `run <file>` | `src/commands/run.ts` | create CTS runtime and execute entry |
| `serve <file>` | `src/commands/serve.ts` | load the default `{ fetch, onListen? }` export and own the HTTP listener |
| implicit `<file>` | `src/main.ts` + `run.ts` | shorthand for `run` |
| `eval <code>` | `src/commands/eval.ts` | evaluate source |
| `repl` | `src/commands/repl/` | interactive evaluation |
| `test [paths]` | `src/commands/test.ts` | child-process test runner |
| `task [name]` | `src/commands/task.ts` | Deno/package task execution |
| `cache [file]` | `src/commands/cache.ts` | dependency scan and lock persistence |
| `pack <file>` | `src/commands/pack.ts` | create `.jspack` container |
| `setup` | `src/commands/setup.ts` | install Node, Bun, and shared polyfill sources into cache |
| `exec <bin>` | `src/commands/bin.ts` | resolve and spawn package binaries |

The first non-flag token determines command versus implicit run. Once the
script entry is found, remaining tokens are script arguments and must not be
reinterpreted as cno flags. The parser also reconstructs runtime argv so
`Deno.args` and `process.argv` work consistently across commands.

Common option families:

```text
--cache-dir=<dir>       --lock-dir=<dir>       --no-lock       --frozen
--reload                --precache            --disable-cache
--no-http               --no-jsr              --no-node
--no-oxc                --ignore-scripts      --npm-mode=normal|soft|hard
--silent                --inspect[=host:port]
--inspect-brk[=host:port]                       --inspect-wait[=host:port]
```

Keep help text and parser behavior synchronized with `src/help.ts`,
`src/cli.ts`, and the owning command. Deno permission and unstable flags are
accepted as compatibility no-ops where the parser recognizes them.

### Inspector

The CDP inspector is split across `src/inspector/`:

```text
DevTools
  <-> worker WebSocket server and CDP dispatcher
  <-> transport/RPC
  <-> main inspector state and object store
  <-> native debug hooks
```

| Directory | Responsibility |
| --- | --- |
| `src/inspector/main/` | execution state, object store, pause controller, RPC handlers |
| `src/inspector/worker/` | WebSocket server, discovery endpoints, CDP dispatch |
| `src/inspector/transport/` | main/worker message channels |
| `src/inspector/domains/` | Debugger, Runtime, Console, Network, Fetch, Page, Target |
| `src/inspector/shared/` | protocol types and RPC contracts |

Inspector attaches before `createLoaderApplication()` installs engine hooks.
The kernel observes linked modules and notifies the current Inspector across
reopen. Changes to pause/resume behavior must consider remote object lifetime
and release of paused-scope objects. Discovery metadata and WebSocket URLs are
separate contracts from protocol attach.

## Build System

### Dependencies

The normal JavaScript dependency setup is:

```sh
pnpm install
```

The native build requires CMake, a C compiler, and a usable `cjsc` build path.
OXC additionally needs a Rust toolchain. QUIC/HTTP2 options may need OpenSSL,
nghttp2, or the relevant submodule.

### Normal Build

```sh
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build
```

The staged output is `build/stage/cno` or `build/stage/cno.exe`. The root
`CMakeLists.txt` builds circu.js, bundles the TypeScript runtime through
`scripts/bundle.mjs`, converts the bundle to bytecode, and links the final
binary.

For this checkout, `build.ps1` and `build.sh` build the main binary, attempt to
build optional OXC, and collect output under `dist/exe/`. Optional extension
failure should leave the default runtime usable through the transform fallback.

Useful CMake options include:

```text
-DCNO_BUNDLE_MINIFY=ON
-DCNO_EMBED_EXT_H2=ON
-DCNO_EMBED_EXT_QUIC=ON
-DCJSC_PATH=<path>
-DCNO_EXT_DIR=<path>
```

Do not assume a TypeScript source edit is visible in an already-built binary.
Use the layer table below:

| Changed area | Usual validation update |
| --- | --- |
| `cno/src/node/`, `cno/src/bun/`, or `cno/src/utils/` only, excluding bootstrap internals | run `build/stage/cno setup` |
| `src/`, `cts/`, Web API, Deno API, CNO bootstrap | rebuild staged binary |
| `circu.js/` native code or declarations | rebuild; run native and affected API tests |
| `http/` | rebuild/bundle as required; run HTTP and affected compatibility tests |
| `ext-oxc/`, `ext-quic/`, HTTP2 extension | build the extension and validate the enabled path |

## Testing

The cno runner discovers `[._]test.[jt]sx?` files, skips generated/vendor
directories and recursively discovered files whose first 1 KiB contains a
standalone `// @cno-host: false` line, and runs each test file in a child
process. Explicitly named files bypass the extension and host-marker filters.
Repeatable `--exclude`/`--ignore` patterns are applied after root resolution and
also exclude explicitly named files; an empty result still requires
`--permit-no-files`.
This is intentional: process, signal, worker, and exit behavior should be
exercised in a real child.

Focused buckets:

```sh
build/stage/cno test tests/cjs
build/stage/cno test tests/cts
build/stage/cno test tests/deno
build/stage/cno test tests/node
build/stage/cno test tests/webapi
```

General rules:

- Test important, complex behavior and ownership contracts. Do not add tests
  merely to check API existence or mechanically add a regression per bug;
  prioritize improving the implementation over accumulating shallow tests.
- Documentation and source-only reviews do not require builds or tests. Respect
  explicit validation limits; run focused checks only when they add evidence
  for the changed contract.
- Run the smallest bucket covering the changed contract, then broaden for
  shared runtime, loader, native, or HTTP changes.
- A test file count is not the same as the number of individual test cases;
  inspect per-test output when diagnosing counts.
- Child processes and workers need explicit `error` and `exit` handling so
  spawn failures do not become opaque outer timeouts.
- Inner polling/retry deadlines must be smaller than the enclosing test
  timeout. Retry transient readiness errors, not definitive HTTP or process
  failures.
- Use distinctive temporary paths per investigation. Do not share a cache
  directory between concurrent runs.
- Differential behavior should be compared against the available Node/Deno
  oracle when the compatibility contract is unclear, then captured as a
  regression test.

For executable changes, the normal focused checks are:

```sh
pnpm run type-check
build/stage/cno test <focused paths>
```

Run `setup` or rebuild first when the changed layer requires it. For native
changes, also run the narrowest relevant C/runtime test and inspect stderr for
teardown or loader errors.

## Debugging And Caches

Enable focused logs with comma-separated categories:

```sh
DEBUG=resolver,npm,jsr build/stage/cno run app.ts
DEBUG=loader,source,transformer,oxc build/stage/cno run app.ts
DEBUG=precache,deps,lock build/stage/cno cache
DEBUG=* build/stage/cno run app.ts
```

Useful categories include `resolver`, `pkg`, `npm`, `jsr`, `lock`, `loader`,
`source`, `transformer`, `oxc`, `artifact`, `precache`, `deps`, `pack`,
`runtime`, `setup`, `task`, and `http`. Keep new logs sparse in hot paths.

The main cache locations are:

| Store | Typical owner/location |
| --- | --- |
| CTS source/package cache | `CTS_CACHE_DIR` or the user `.cts` directory |
| compiled artifacts | `<cacheDir>/artifacts/`, keyed by source/transform identity and checked against native ABI |
| npm packages | `<cacheDir>/npm/<name>@<version>/` |
| Node polyfills | `<cacheDir>/node/` |
| resolution lock | project root or configured lock directory |
| packed modules | mapped `.jspack` container with lazy module views |

Use a private `CTS_CACHE_DIR` for cache-sensitive work. A stale cache contains
copies of polyfills and package sources and can make a correct source edit look
ineffective. Refresh with `cno setup` or `cno cache` as appropriate before
interpreting results.

Artifact misses are normal when source, language, payload, compiler revision,
transform settings or native ABI differ. A failed restore invalidates that
artifact and retries from source; it does not justify deleting unrelated caches.
For syntax/transform failures inspect the original source location and active
source map before assuming stale bytecode.

## Adding Or Changing Features

### Native Builtin

1. Add `circu.js/src/mod_<name>.c` and its initialization function.
2. Register the module in `circu.js/src/modules.c`.
3. Add/update declarations in `circu.js/types/`.
4. Add a focused runtime test and rebuild.

### Web or Deno API

1. Implement in the owning `cno/src/webapi/` or `cno/src/deno/` area.
2. Wire bootstrap/index exports if the API is new.
3. Keep protocol/native helpers in their owning lower layer.
4. Add a test for observable behavior and relevant error/cleanup paths.

### Node Builtin

1. Add/update `cno/src/node/<name>/mod.ts` and `index.ts` as appropriate.
2. Register the name in `cts/src/resolve/builtins.ts` when needed.
3. Keep implementation dependencies inside `cno/src/node/` or use a native
   module through `import.meta.use()`.
4. Run `cno setup` before testing the staged binary.

### Loader Protocol

1. Use a disposable `LoaderExtensions.registerProtocol()` for a custom protocol;
   builtins belong under `cts/src/resolve/protocols/`.
2. Define canonical identity, source digest, payload and sync/async behavior.
3. Review attributes, parent context, cacheability, lock/pack policy and errors.

### Inspector

Update the relevant domain plus shared protocol/RPC types, main state, worker
transport, and focused CDP tests as one contract. Check object lifetime on
pause/resume and discovery behavior when changing debugger setup.

### Native Extension

Follow the extension README, CMake registration, and staged loading path. Keep
the default build working when an optional extension is absent. Test both the
enabled path and the fallback when the feature has one.

## Documentation Map

Use these documents for details rather than expanding this file with every
compatibility finding:

- `docs/architecture.md` - runtime layers, bootstrap, and execution flow
- `docs/cts-v4.md` - unified module semantics, loader boundaries and ownership
- `docs/module-loading.md` - resolver, compiler, cache, lock, and pack behavior
- `docs/polyfills.md` - Web, Deno, Node, and CNO compatibility surfaces
- `docs/cli.md` - command routing and flags
- `docs/build-test.md` - build and validation recipes
- `docs/inspector.md` - CDP inspector architecture
- `docs/native-extensions.md` - extension model and options
- `docs/api-surfaces.md` - public and semi-public API boundaries
- `TODO.md` - open findings from wiring reviews: known failing suites, their
  causes, and the fixed regressions worth remembering
- `readme.md` - contributor overview

When this guide and current code disagree, verify behavior in code and tests,
then update the detailed document or this summary at the appropriate level.
