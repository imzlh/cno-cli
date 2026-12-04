# Module Loading

CTS v4 is the embeddable loader used by `cno-cli`. It resolves source, builds
one QuickJS module graph, and evaluates JavaScript, TypeScript, JSON, WASM,
text, and byte payloads through the same pipeline. CTS does not classify an
executed module as CommonJS or ESM: static imports, dynamic imports,
`require()`, and `module.exports` can coexist in one source module.

## Composition

| Area | Owner | Responsibility |
| --- | --- | --- |
| Runtime | `cts/src/runtime/` | `V4Runtime`, entry identity, `import.meta`, hook leases, disposal |
| Loading | `cts/src/load/`, `cts/src/extensions/` | Source providers, Node hook adaptation, scoped protocols and transforms |
| Resolution | `cts/src/resolve/` | Canonical identities, package/protocol resolution, request profiles |
| Compilation | `cts/src/compile/` | Unified compiler, private lexical hosts, payload adapters |
| Graph | `cts/src/model/`, `cts/src/graph/` | Numeric payload/operation enums, records, transactions, linking, evaluation |
| Source | `cts/src/source/` | OXC/Sucrase transforms, source maps, artifact cache |
| Persistence | `cts/src/lock.ts`, `cts/src/pack/` | SQLite resolution state and JSPACK validation/reading |
| Application | `src/loader/` | cno composition, installation, lifecycle scripts, and pack writing |

The standalone entry (`cts/main.ts`) composes `runtime/standalone.ts` for
run/eval use. It leaves setup, dependency installation, tasks, lifecycle
scripts, and pack creation to the host application.

## Resolution And Identity

`specPath` is the canonical graph identity. `localPath` is the readable source
or cache location and may differ from it. File URLs, npm packages, builtins,
HTTP/JSR modules, data URLs, blobs, and packs each retain their protocol-owned
identity. Query and hash suffixes remain part of the identity and of
`import.meta.url`.

Each source request retains its occurrence number, operation, decoded
specifier, attributes, conditions, policy version, and (when available) UTF-16
source range. Repeated specifiers therefore remain separate graph edges.

`LoaderExtensions` provides disposable protocol, transform, and condition
registrations. Reserved builtin and pack protocols cannot be replaced. Node
customization hooks enter through the source adapter; they do not create a
second execution pipeline. Synchronous `require()` rejects providers that can
only load asynchronously.

## Unified Module Semantics

Every record receives private lexical bindings for `require`, `module`,
`exports`, `__filename`, and `__dirname`; these are not globals or generated
wrapper text. The initial `exports` value is a proxy. Assigning
`module.exports` replaces the require result without changing static export
cells or retargeting the `exports` binding.

After evaluation, `require()` returns the open namespace when no replacement
was made, and the exact replacement value otherwise. Static imports always use
the namespace. Runtime-created export names are visible on the source
namespace and explicit named forwards, but do not leak through `export *`.

`PayloadKind` is numeric and describes the payload (`JavaScript`, `Json`,
`Wasm`, `Text`, or `Bytes`). `ModuleOperation` is also numeric and describes
an edge (`StaticImport`, `DynamicImport`, or `Require`), never an execution
format.

## Graph And Evaluation

Preparation creates unpublished records, native modules, lexical hosts, and
dependency slots. A transaction links and publishes them together; rollback
removes every staged record while retaining already-published dependencies.
Cycles use registered records and live cells without evaluating a body twice.
Synchronous `require()` never starts an event loop or re-enters an evaluating
body. A graph with unresolved top-level await throws
`ERR_REQUIRE_ASYNC_MODULE` for synchronous require.

Entry evaluation is not disposal. Timers, workers, later imports, and exit
handlers may still need the runtime. Disposal is idempotent and rejects later
loads; replacing runtime hooks must not let an old runtime detach its
replacement.

## Transforms And Artifacts

Source transforms use OXC when enabled and Sucrase as the fallback. Transform
diagnostics are normalized at `cts/src/source/transform.ts`. Artifacts are
accelerators, not authority: their keys include canonical identity, readable
location, source digest, payload/language, compiler and transform revisions,
loader contract, host bindings, and native ABI. A mismatch or failed restore
falls back to source and invalidates the stale artifact.

Source maps are stored with artifacts and restored under canonical identity so
warm-load diagnostics keep original locations. Inline or runtime-only sources
do not silently become persistent cache entries.

## Lock And JSPACK

`cts.lock` stores authoritative resolved modules and ordered edges. It is not a
complete package-manager lockfile. `cno cache` writes it; normal execution is
read-only or in-memory, and `--no-lock` disables persistence.

The application writer captures a resolved graph into JSPACK v5. CTS validates
the manifest, identities, ranges, digests, typed edges, and optional artifacts,
then exposes one lazy mapped container. Missing pack edges fail closed instead
of falling through to files, npm, network, or newly registered hooks. Source
blobs remain available when an artifact is missing or incompatible.

## Cleanup

The loader factory owns its resolver, extension registry, runtime, and hook
lease. Creation failure releases partial resources; cleanup is idempotent.
Cross-realm lifecycle and bridge coordination uses the existing evbus channels,
not process-global current-runtime slots.
