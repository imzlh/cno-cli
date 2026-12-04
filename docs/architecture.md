# Architecture

`cno-cli` is an integrated runtime whose user-facing binary is `cno`. The
loader is a separate, reusable CTS v4 component; compatibility APIs and
project workflows remain in the host application.

```text
cno command
  -> src/main.ts / src/kernel.ts
  -> src/loader/application.ts
  -> CTS V4Runtime
  -> cno Web, Deno, Node, and Bun APIs
  -> circu.js native modules
  -> QuickJS + libuv
```

## Layers

| Layer | Directory | Responsibility |
| --- | --- | --- |
| CLI and kernel | `src/` | Parsing, dispatch, Inspector, setup/cache/tasks/tests, process lifetime |
| Application loader | `src/loader/` | CTS composition, Node bridge, dependency installation, lifecycle scripts, pack writing |
| CTS | `cts/` | Resolution, source providers, transforms, unified graph/evaluation, locks and pack reader |
| Compatibility APIs | `cno/` | Web, Deno, Node, Bun, and CNO namespaces |
| Protocol library | `http/` | Raw HTTP/TCP/TLS protocol helpers |
| Native runtime | `circu.js/` | QuickJS, libuv, native modules, workers, bytecode and native lifetimes |
| Optional extensions | `ext-oxc/`, `ext-quic/`, `http/ext-h2/` | Native transforms, QUIC, and HTTP/2 support |

## Command And Runtime Flow

`src/main.ts` initializes the compatibility layer and prepares kernel options.
For commands that execute code, `src/kernel.ts` attaches Inspector hooks first,
then `src/loader/application.ts` creates the resolver, extension registry,
transformer, `V4Runtime`, and engine hook lease. The command loads and evaluates
an entry through CTS. Closing the kernel disposes Inspector and the application
exactly once.

```text
src/main.ts
  -> src/kernel.ts
  -> src/commands/run.ts | eval.ts | repl/ | test.ts
  -> src/loader/application.ts
  -> cts/src/runtime/v4.ts
  -> resolve -> load -> transform -> graph transaction -> evaluate
```

Standalone CTS (`cts/main.ts`) supports loader-focused run/eval entry points.
It does not own npm installation, setup, tasks, lifecycle scripts, or the CLI's
pack writer. Those remain application responsibilities.

## Compatibility Bootstrap

`src/main.ts` imports `cno/src/main.ts` before dispatch. The bootstrap order is:

```text
cno/src/webapi/index.ts
  -> cno/src/deno/index.ts
  -> cno/src/cno/index.ts
  -> cno/src/node/_internal/inject.ts
  -> cno/src/bun/_internal/inject.ts
```

`process`, `Buffer`, and Bun globals are lazy bridges. Bun implementations stay
setup-managed source; only their small lazy injector belongs in the main
application bundle.

## Ownership Boundaries

- CTS owns loading mechanics. It must not absorb Web, Deno, Node, task, or
  installation implementations.
- `src/loader/` owns project composition, dependency scans, cache workflows,
  lifecycle scripts, and JSPACK construction.
- `cno/` owns compatibility APIs and obtains shared native functionality through
  `import.meta.use()`.
- `http/` owns raw protocol state. Web `Request`/`Response`/`Headers` and Node
  server compatibility belong in `cno/`.
- `circu.js/` owns QuickJS, libuv, native module behavior, and resource
  lifetimes; native declaration changes update `circu.js/types/`.

## One Module Pipeline

CTS v4 treats JavaScript and TypeScript as inputs to one strict QuickJS module
pipeline. A module may combine static imports/exports, dynamic import,
`require()`, and `module.exports`; no CJS/ESM execution bit exists in graph
identity, lock rows, or packs. File extensions select source language, while
package conditions select resolution targets for a request.

The graph uses numeric payload and operation enums, canonical `specPath`
identities, private lexical host cells, staged transactions, and live export
cells. Synchronous require never runs a nested event loop. Runtime-created
export names do not propagate through `export *`. These contracts are defined
in `docs/cts-v4.md` and implemented under `cts/src/model/`, `graph/`, and
`compile/unified.ts`.

## Hooks And Cross-Realm Coordination

The native engine exposes replacement-style module hooks. One active
`V4Runtime` owns a hook lease per QuickJS runtime, shared by its contexts.
Installing another CTS runtime replaces the active lease, and disposing an old
one cannot detach its replacement. Inspector attachment precedes CTS hook
installation so both can compose.

Lifecycle events, worker configuration, exit status, and shared bridges use
the existing evbus channels. New global current-runtime slots are not part of
the architecture. Workers own separate QuickJS runtimes and hook leases.

## Stores And Artifacts

| Store | Typical location | Owner |
| --- | --- | --- |
| CTS cache | `~/.cts` or `CTS_CACHE_DIR` | CTS configuration and source/artifact cache |
| npm store | `<cacheDir>/npm/<name>@<version>` | application cache workflow and npm resolver |
| Node/Bun setup | cache-managed source tree | `src/commands/setup.ts` |
| Resolution lock | project root or cache directory | `cts/src/lock.ts` and application policy |
| JSPACK | one mapped container, lazy views | application writer and CTS pack reader |

`cno cache` is the command that scans dependencies, writes `cts.lock`, and may
materialize package links or run lifecycle scripts. Normal run/eval/repl/test
commands read existing lock state or use memory-only resolution.

## Native And Validation Boundaries

Changes in `src/`, CTS, Web/Deno/bootstrap code, or native modules normally
require a staged binary rebuild. Node/Bun/utils-only changes can usually use
`cno setup` to refresh setup-managed sources. Native and extension changes must
also review callback ownership, QuickJS value lifetimes, allocator pairing, and
the matching declarations. Tests should target important public contracts and
remain focused; architecture documentation is not a release certificate.
