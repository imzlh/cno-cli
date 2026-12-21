# CTS v4 Architecture

CTS targets version `4.0.0` as an embeddable module loader with a small
standalone entry. It specializes in resolution, source loading, transformation,
module graphs and evaluation. Project commands and compatibility APIs belong to
the host application. There is no source, lock or pack compatibility promise
with earlier major versions.

## Execution And Ownership

```text
cno-cli
  src/main.ts -> src/kernel.ts -> src/loader/application.ts
                                  -> CTS V4Runtime

standalone CTS
  cts/main.ts -> runtime/standalone.ts -> CTS V4Runtime

V4Runtime
  load/ + extensions/ -> resolve/ + source providers
  compile/unified.ts  -> source transforms + payload adapters
  graph/              -> native staged modules -> link -> evaluate
```

| Owner | Responsibility |
| --- | --- |
| `cts/src/runtime/` | Runtime API, entry identity, import.meta, hook leases and owned cleanup |
| `cts/src/model/`, `graph/` | Numeric enums, canonical identities, records, transactions and evaluation |
| `cts/src/load/`, `extensions/` | Source providers, synchronous Node hook adaptation and scoped protocol/transform/condition registrations |
| `cts/src/resolve/` | Protocol/package resolution and reusable package-store primitives |
| `cts/src/source/` | OXC/Sucrase transformation, source maps and compiled artifacts |
| `cts/src/compile/` | One module compiler, lexical hosts and non-JavaScript payload adapters |
| `cts/src/lock.ts` | Versioned SQLite resolution state |
| `cts/src/pack/` | Container format, integrity, identities, lazy reader and session |
| `src/loader/application.ts` | cno composition, Node bridge, diagnostics and application ownership |
| `src/loader/dependencies.ts`, `cache-workflow.ts` | Dependency discovery, installation policy and artifact preparation |
| `src/loader/lifecycle*.ts` | Install-script planning and child-process execution |
| `src/loader/pack-writer.ts` | Resolved graph capture and JSPACK construction |
| `src/tasks/` | Tasks, shell parsing and npm binary execution |
| `cno/src/` | Web, Deno, Node and Bun compatibility implementations |
| `circu.js/` | QuickJS, native module API, event loop and native resource lifetime |

There is no separate CJS compiler, ESM compiler, interop execution bridge,
ParseDriver or parser-worker execution path. CTS does not call back into
application workflows. Its API exposes the loader, graph, providers, extensions,
transforms, artifacts and pack reading without importing task execution or
project installation.

The standalone entry supports run/eval and loader options. It keeps native
arguments intact, opens resolution state read-only and leaves install scripts,
setup, task, cache and pack commands to the host application. The host installs
compatibility APIs and any Node require adapter explicitly.

## One Module Kind

JavaScript and TypeScript are intermediates for one strict QuickJS module
pipeline. A source can use static imports/exports, dynamic import, require and
module.exports together. No source scan, extension or package type creates a
CJS/ESM execution category, and no format bit enters graph identity, locks or
packs. File extensions select source language; package export conditions select
resolution targets for the requesting operation.

Strict module semantics apply uniformly: top-level return is invalid, top-level
this has no receiver, and undeclared assignment is an error. CTS does not restore
sloppy execution or CJS wrapper arguments through an alternate evaluator.

TypeScript type-only declarations and exports are erased without creating
runtime namespace properties. Value imports or forwards of erased types follow
the ordinary open-export rules; reading an unpublished cell throws a
ReferenceError instead of synthesizing an undefined value.

Numeric `PayloadKind` selects JavaScript `0`, JSON `1`, WASM `2`, text `3` or
bytes `4`. Payload adapters produce modules through the same graph. Numeric
`ModuleOperation` selects static import `0`, dynamic import `1` or require `2`.
It describes an edge, not the target's execution format.

JSON payloads accept strict JSON with an optional leading BOM. Their default
export and require result share the exact parsed value, including null and
scalar roots. Parsing uses a private loader binding on cold and artifact-backed
evaluation; changing the user realm's JSON methods does not change the payload.

## Identity And Resolution

`specPath` is the canonical module identity. `localPath` identifies readable
source/cache bytes and may differ from it. Ordinary local files use encoded
file URLs, so filesystem paths and equivalent file URLs share one identity.
Literal query/fragment characters in filenames are encoded separately from
request suffixes. npm, builtins, packs and custom providers own their identities.
Payload views have distinct module identities while retaining the source
location needed for relative resolution.
Query/hash suffixes and original hook URLs must survive canonicalization and
import.meta conversion. Hook URL metadata does not create another graph identity.

Each scanned request retains its occurrence, operation, decoded specifier,
attributes and optional UTF-16 source span. Resolution also records effective
conditions and the resolution-policy version. Repeated requests cannot be
collapsed merely because their specifier strings match. Static imports bind
native dependency slots; dynamic and require occurrences remain runtime edges,
including explicitly unknown or deferred requests.

Resolver request caches, frozen locks and packed edges distinguish operation,
conditions and canonicalized attributes. A cached module identity alone cannot
satisfy a missing frozen edge. Inspection paths do not evaluate source or
overwrite execution resolutions with inspection-only conditions.

`LoaderExtensions` owns disposable protocols, transformers and conditions.
Reserved builtin/container protocols cannot be replaced. Async entry/import
paths can prefetch asynchronous providers when no synchronous Node customization
hook intercepts that phase. `node:module.registerHooks()` remains synchronous even
for dynamic imports, so an intercepted resolve or load phase requires a provider
with the matching synchronous operation. Synchronous require and native static
hooks likewise reject providers that only support asynchronous work. Node
customization hooks enter through the source adapter, without another execution
pipeline.

## Lexical Hosts And Result Values

Each record supplies private lexical require, module, exports, __filename and
__dirname bindings before linking. Source declarations shadow these names
normally. They are not globals or text prepended to source; an unset native host
cell retains TDZ behavior. Bindings are sealed before resolution/function
creation, not merely when a status flag later changes.

The initial exports value is a proxy. The exports binding keeps that value when
module.exports is replaced. Lexical module.exports reads the initial proxy until
assignment and then returns the exact assigned value, even when it is nullish
or a primitive, function or object. It never switches to the namespace
projection just because evaluation finishes.

The require result is independent. After successful evaluation, no explicit
replacement means require returns the native open namespace; explicit replacement
means it returns the exact replacement. Static imports always observe namespace
cells. Replacing the result slot does not erase or rewrite static exports.

Enumerable writes through the initial exports proxy publish runtime names;
object and function replacements publish their enumerable own names and exact
default result while preserving static-name precedence. Primitive replacements
remain the exact default/result value and do not synthesize names by boxing the
primitive. Later mutation of an arbitrary replacement object does not turn that
object into the initial publication proxy.

The native namespace keeps stable identity and shared export cells. Runtime
names are visible on their source namespace and through direct named imports or
explicit named forwards. They do not propagate through export-star edges.
For example, `export { value } from './source'` can forward its runtime cell;
`export * from './source'` does not acquire its runtime-created names. This
keeps export-star behavior independent of evaluation order and cyclic graph
origin reservation. Static names and ambiguous star exports keep ordinary
module precedence/ambiguity rules.

Bare Bun uses the same machinery with a narrow namespace policy: default import
and require obtain the Bun object, while its public namespace has no own default
property. The hidden-name policy applies before linking and to later runtime
publication. Bun implementations remain setup-managed source; only the lazy
global injector enters the main application blob.

## Transactions, Cycles And Top-Level Await

A graph owns one published ModuleRecord for each identity. States are staged,
prepared, linked, evaluating, evaluating-async, evaluated, failed and disposed.
Preparation creates unpublished native modules, lexical hosts and dependency
slots. Commit validates graph ownership and dependencies, links the native
transaction and publishes records together. Failure rolls back every staged
record/module while preserving already published dependencies.

Precache preparation produces artifacts in a temporary staged transaction and
rolls it back. It does not publish executable records or initialize entry metadata
for a later run. In particular, preparation must not freeze import.meta.main
before the real entry and explicit language override are known.

Cycles use registered records and live cells without evaluating a body twice.
Sync require never starts a nested event loop or re-enters an evaluating body.
An ordinary synchronous cycle may observe an initialized result slot; an
unavailable result fails deterministically. An unresolved async/TLA graph throws
ERR_REQUIRE_ASYNC_MODULE rather than returning a partial namespace. Async import
observes the same evaluation promise, including evaluation started by native
static loading, and preserves its failure.

## Artifacts And Source Maps

Artifacts are optional acceleration, not module authority. Their keys cover
canonical identity, local location, source digest, payload/language,
compiler/transform revision, loader contract and host binding names. The artifact
header also checks native ABI/platform metadata and payload integrity. Source
must have a persistent cacheability contract; inline/runtime-only providers do
not silently acquire a disk cache.

Source, language, compiler, transform or ABI changes cause a miss. A failed
bytecode restore invalidates the artifact and rebuilds from source. Disabling
cache skips persistent artifact access. Hook or extension changes disable keys
that assume stable providers/transforms; registration epochs remain process-local
and are not persistent module identity. Published graph records keep their
runtime identity; changing source does not hot-replace an evaluated record.

Loader-provided maps compose with language-transform maps. Maps are registered
under canonical module identity and stored/restored with artifacts, so warm
loading preserves original diagnostic locations. Unsupported map shapes fail
explicitly rather than silently applying incorrect line/column offsets.

## Lock And JSPACK

The resolution lock uses schema 6. Its module rows retain canonical specifier,
readable path and payload kind. Ordered requests and resolved edges are separate
from source/artifact content: edges retain parent, occurrence, operation,
specifier, conditions, attributes, policy version and target. Writable cache
workflows back up and regenerate older unsupported schemas. Newer schemas require
a newer cno and are never downgraded or replaced. Read-only execution does not
rewrite locks, and frozen resolution fails when required state is absent.

A self-contained data URL owns its decoded bytes and regenerable cache location.
Lock hits preserve the selected data identity and request edges while the data
provider materializes that identity in the current cache. Other locked source
locations remain authoritative.

JSPACK v5 stores canonical pack identities, payload/language, source ranges and
digests, typed edges and optional fingerprinted artifacts. CTS validates versions,
manifest integrity, ranges and digests, and exposes lazy views over one mapped
container. Retained source allows loading when an artifact is unavailable or
incompatible. The application writer owns discovery and capture; CTS owns the
container contract and reader.

Pack resolution is offline and closed over recorded edges. A missing request,
including an unknown computed runtime request, cannot escape into host files,
npm/JSR/network resolution, registered custom protocols or Node hooks. Builtin
edges resolve to the host's current setup-managed implementations without
embedding those implementations into a pack. Project materialization uses the
resolved install graph rather than resolving semver ranges a second time.

## Disposal And Application Lifetime

The loader factory owns its resolver, extension registry, runtime and hook lease.
Creation failure releases what was acquired; disposal is idempotent and further
loading rejects with ERR_CTS_RUNTIME_DISPOSED. Disposing an old runtime cannot
detach replacement hooks or close another application's process-owned pools.
Published native module handles remain alive while namespaces, values and native
engine references need them; disposal is not arbitrary module unloading.

Entry evaluation finishing is not process completion. Timers, workers, exit
handlers and later imports can still need the loader, so standalone execution
keeps it until native exit. The cno kernel owns Inspector ordering and application
lifetime; it attaches Inspector before installing runtime hooks. Process exit
owns shared connection-pool/global-cache cleanup. Cross-realm bridges and
lifecycle coordination use evbus, not new global current-runtime slots.

Maintainers should review these contracts in their owning layer. Keep tests few
and focused on important semantics and ownership; documentation or source-only
review does not require running builds or a broad suite. This document records
architecture and invariants, not a release or validation certificate.
