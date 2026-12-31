# Inspector

The inspector implements a Chrome DevTools Protocol-compatible debugging
surface for `cno`.

Place Inspector options before the command:

```sh
cno --inspect[=host:port] run app.ts
cno --inspect-brk[=host:port] eval "code"
cno --inspect-wait[=host:port] test tests/
```

The CLI retains Inspector options in the command region without activating them.
Tokens after the entry are script arguments.

## Attach Timing

`src/inspector/options.ts` interprets normalized core options.
`src/kernel.ts` owns attachment for commands that execute code, before creating
the CTS runtime. This ordering lets the Inspector wrap module lifecycle hooks
before CTS installs its own `engine.onModule()` handler.

```text
prepareKernel / inspectOptions
  -> create Inspector
  -> attach
  -> createRuntime
  -> install bridge and runtime init hook
  -> load entry
```

## Directory Layout

| Path | Role |
| --- | --- |
| `../src/kernel.ts` | Runtime session, Inspector attachment and lifetime |
| `../src/inspector/options.ts` | Core Inspector option and address validation |
| `../src/inspector/bridge.ts` | Runtime bridge for opening, closing, and querying the Inspector |
| `../src/inspector/index.ts` | Public inspector composition entry |
| `../src/inspector/main/` | Main-thread state, object store, pause controller, RPC handlers |
| `../src/inspector/worker/` | Debug worker, WebSocket server, CDP dispatcher |
| `../src/inspector/transport/` | Main/worker endpoints and message transports |
| `../src/inspector/domains/` | CDP domain implementations |
| `../src/inspector/shared/` | Protocol types, wire messages, RPC contract |
| `../circu.js/src/mod_debug.c` | Native debug hooks |

## Main And Worker Split

The inspector uses a worker to host the WebSocket/CDP server while the main
runtime owns execution state.

```text
DevTools
  <-> worker WebSocket server
  <-> worker CDP dispatcher
  <-> transport/RPC
  <-> main Inspector state
  <-> native debug hooks
```

## CDP Domains

Domain implementations live in `src/inspector/domains/`.

Important domains:

- `DebuggerDomain`: breakpoints, pause, resume, stepping, script events
- `RuntimeDomain`: evaluate, callFunctionOn, object inspection
- `ConsoleDomain`: console message buffering and forwarding
- `NetworkDomain`: fetch/serve/WebSocket network events
- `FetchDomain`: request interception surface
- `PageDomain`: page/frame lifecycle events
- `TargetDomain`: target discovery and attachment behavior

## Object Lifetime

Remote objects are stored and released by object group. Paused-scope objects
need to remain valid while execution is paused and be released when the runtime
resumes.

Runtime.getProperties on built-in context stores follows the prototype chain
when ownProperties is omitted or false, preserves nearest-property shadowing,
and returns Symbol descriptors and [[Prototype]] handles. Accessor inspection
reads descriptors without invoking getters. Results are bounded by the active
memory tier; a response can contain fewer than 500 descriptors when retaining
all returned handles would exceed the object-store budget.
Runtime.queryObjects uses the retained object store for fallback Contexts and
an optional application adapter for page-owned realms; it does not enumerate
unretained heap objects. Retained results are identity-deduplicated, include
indirect prototype descendants, skip Proxy chains without invoking traps, and
use the target native realm's Array. Prototype traversal is bounded to 500 levels.

When changing pause/resume behavior, check both:

- domain state transitions in `DebuggerDomain`
- object store lifetime in the main inspector state

## Runtime And Bridge Lifetime

The kernel session separates completion of entry evaluation from terminal
teardown. `finish()` marks evaluation complete and calls `allowProcessExit()`;
it does not remove the bridge or destroy the runtime. Timers and other pending
work can continue using `node:inspector`, and an Inspector opened after
`finish()` is also allowed to stop keeping the process alive.

The runtime installs one init hook that consults the current Inspector. Closing
and reopening the Inspector therefore does not accumulate hooks or retain a
previous Inspector's callback. Bridge `close()` detaches the current Inspector
while permitting a later open; terminal `dispose()` also removes that bridge
and prevents new opens. Removing an older bridge does not remove a newer
session's bridge.

`KernelRuntime.close()` shares one promise across repeated calls. It disposes the
bridge and releases runtime resources even when detachment fails. Failed
construction or initialization closes the partial session and preserves the
original failure. `run` and `eval` call `finish()` after evaluation; the REPL
calls `close()` when its session ends.

CLI process cleanup is registered at native `EV.EXIT`, after user exit/unload
handlers, rather than at the end of entry evaluation. The preceding
`EV.BEFORE_EXIT` synchronizes the native exit status without starting an exit
poll or stopping pending work.

## Discovery Surface

The debug worker serves `/json` discovery endpoints and WebSocket targets.
Discovery semantics are separate from whether WebSocket attach works. If a test
or frontend cares about target `type`, `url`, or WebSocket URL shape, inspect
the worker server and target domain together.

## Application Extensions

The bridge published on `cno.inspector` is also available as `CNO.inspector`.
An application can provide its own target metadata, execution contexts, and CDP
domains without accessing the worker or the WebSocket transport directly:

```ts
const page = CNO.inspector.registerContext({
  name: 'page',
  origin: 'https://example.test',
  evaluate: (expression) => evaluateInPageRealm(expression),
  remoteObject: (value, group) => serializePageObject(value, group),
  resolveObject: (objectId) => resolvePageObject(objectId),
  getProperties: (objectId, options) => getPageProperties(objectId, options),
  callFunctionOn: (source, objectId, args) => callPageFunction(source, objectId, args),
  awaitPromise: (objectId) => awaitPagePromise(objectId),
  releaseObject: (objectId) => releasePageObject(objectId),
  releaseObjectGroup: (group) => releasePageObjectGroup(group),
})

const domain = CNO.inspector.registerDomain('PageHost', {
  getState: () => ({ ready: true }),
  reload: async ({ hard }) => reloadPage({ hard: hard === true }),
})

CNO.inspector.setTarget({
  type: 'page',
  title: 'Example',
  url: 'https://example.test/',
})
```

Context callbacks execute on the main runtime thread. A context owns its
`executionContextId` and stable `uniqueContextId`; disposing the returned handle
emits `Runtime.executionContextDestroyed` and removes buffered console entries.
The worker rejects unknown or conflicting context selectors instead of routing
them to the default CNO context.
Closing the inspector revokes mounted contexts and their objects; bridge
registrations remount with fresh context IDs and generated unique IDs on reopen.
Group cleanup uses per-object release callbacks when no group callback is supplied.
New references to a releasing group are rejected until cleanup and prior adapter operations settle.
Normal close waits for this drain before remounting registrations; force-stop stays synchronous.
An application-owned domain can call `context.matches(params)` before acting on
`Runtime` selectors; omitted selectors match only contexts marked
`auxData.isDefault`.
For example, a page Runtime handler can reject a selector mismatch with
`throw new inspector.ProtocolError(-32000, 'Command targets another execution context')`.

The application domain handler also executes on the main thread. `emit()` sends
an event only to the current DevTools connection, and `InspectorSession.isCurrent()`
must be checked before retaining asynchronous work. An application can extend a
built-in domain such as `Runtime`; CNO keeps the built-in lifecycle and object
release handling around the application command where required, while the
application command supplies the page-specific behavior.

For non-primitive values from another QuickJS `JSContext`, implement
`remoteObject` and `resolveObject` in the registration. Add `getProperties`,
`callFunctionOn`, `awaitPromise`, and release callbacks when the page exposes
those operations. If these object callbacks are omitted, CNO supplies a
context-local, namespaced object store that keeps values out of the main
context's object ID space. Application-owned Domain handlers still need to
validate context selectors in their own command parameters; the context handle's
`matches()` method performs that check without exposing registry internals.

## Native Context Debugging

The inspector observes all live QuickJS contexts in its runtime, including
`engine.Sandbox` and application-created page realms. Native context IDs are
runtime-local, monotonic identities; they are not CDP execution context IDs.
To give an application realm its own name, object adapters, and source provider,
register its native identity:

```ts
const debug = import.meta.use('debug')
const page = CNO.inspector.registerContext({
  name: 'page',
  nativeContextId: debug.getContextId(sandbox.global),
  evaluate: (source, filename) => sandbox.call(source, filename),
  getScriptSource: (filename) => readCapturedSource(filename),
})
```

`getScriptSource` receives the exact native filename, not a parsed CDP script ID.
It should return the source or throw when unavailable. Source and script IDs
belong to a context; equal filenames in different contexts remain distinct.
URL breakpoints apply to every matching context, while a script-ID breakpoint
applies only to its script. Paused call-frame IDs are opaque, valid only for the
current pause, and must not be decoded by clients. Frame evaluation and variable
updates use the frame's own realm, not the host's global environment.
Native contexts provide script compilation and global lexical names when an
application omits those adapters. Compiled scripts execute in their original
realm, including synchronous runs while paused. JSON-valued call arguments are
allocated in the selected realm; object-ID arguments retain their exact identity.
Application supplied contexts own their object and property adapters; those
adapters should provide equivalent prototype and Symbol descriptors when the
page realm exposes them.

Runtime.addBinding accepts either executionContextId or executionContextName.
Names match current and subsequently registered contexts, including duplicate
names. Omitting both selectors targets current and future native contexts.
Functions belong to their target realm, accept exactly one primitive string,
and report that realm's CDP executionContextId. Removing a binding, disconnecting,
or closing the inspector revokes callbacks without deleting application globals;
saved functions from an earlier registration remain inert after reattachment.
Explicit contexts without a native identity reject binding installation.
CNO-created native contexts receive unscoped bindings before the Context is
returned to the caller. The compile hook and first debug safepoint remain
fallbacks for contexts created outside that CNO path. Contexts created directly
through external QuickJS APIs, bytecode executed while QuickJS suppresses debug
hooks, and other embedder-owned lifecycle paths are not covered by a universal
initialization guarantee; that requires a separate engine lifecycle change.

New contexts and scripts are announced at event-loop checkpoints and before
pauses. The compile hook records native data only: it does not invoke JS from
the parser or GC finalizers. Capture is enabled only while the inspector is
active, with at most 256 pending scripts and an 8 MiB native queue. The fallback
source cache retains at most 256 scripts and 4 Mi UTF-16 code units. Applications
needing older sources should supply `getScriptSource`. Contexts and code compiled
before attach can still pause, but their original source is not reconstructed.
Historical `scriptParsed` metadata is not replayed for code compiled before attach.
Pending captures replace older entries for the same context and filename. Queue
overflow evicts the oldest captures and invalidates fallback source text rather
than presenting an outdated source as the current script.

Disposing an application registration invalidates its selectors, objects,
compiled expressions, and script IDs; automatic discovery does not resurrect
that realm. Native hosts must call `JS_InvalidateDebugContext(ctx)` when a realm
becomes logically inaccessible, even if its physical destruction is delayed.
`JS_FreeContext` invalidates the identity when its last native reference is freed.
Inspection rejects invalidated native contexts before the next discovery checkpoint.

While paused, source/object/domain callbacks must complete synchronously.
The service loop rejects asynchronous results without driving the event loop.
Promise values can be inspected but not awaited until execution resumes.
Workers run separate QuickJS runtimes and are not combined into this target.
Async stacks, frame restart, live editing, and full DevTools coverage are not
provided by this context bridge.
Lexical visibility follows statement and loop-control safepoints. An arrow
function that never captured `this` cannot recover its lexical receiver during
debug evaluation; it reports an unavailable binding instead of substituting the
call receiver. Use `setVariableValue` for uncaptured frame-local updates.
Exception mode `uncaught` still observes per-frame unwind, not a proven unhandled
exception for the entire runtime. Precise catch/finally and Promise-rejection
classification requires a separate exception-metadata change.

## Task Re-entry

Prefix flags such as `--inspect-wait` cross command shortcuts such as
`cno --inspect-wait run task build` without promoting inactive command options.
If inspector behavior disappears across task execution, inspect:

```text
src/main.ts
src/inspector/options.ts
src/kernel.ts
src/commands/task.ts
cts/src/task.ts
```

before changing transport or domain code.

## Validation

Focused validation usually combines:

```sh
pnpm run type-check
cmake --build build
build/stage/cno test tests/cts/kernel-lifecycle.test.ts
build/stage/cno test tests/node/inspect-flags.test.ts
build/stage/cno test tests/node/inspector.test.ts
build/stage/cno test tests/node/debug-multicontext.test.ts tests/node/cdp-paused-stack.test.ts --concurrency=1
```

Add more CDP-specific tests when changing protocol payloads, paused object
lifetime, or discovery behavior.
