# TODO

## Maintenance update (2026-12-31)

- Inspector debugging now covers live contexts within one QuickJS runtime,
  including automatic discovery, application promotion, realm-owned frames,
  context-scoped scripts and bounded source capture. Native context/scope tests
  pass 9 cases; Inspector tests pass 24 files, loader checks pass 5 files,
  Node-hosted hooks/cache/pack checks pass 17 cases, and QuickJS api-test and
  root type-check pass. Both eview native/CDP CTests and independent WebSocket
  debugger/breakpoint/step checks pass on Linux/musl. Remaining boundaries:
  uncaught exceptions still use per-frame unwind rather than full-runtime
  catch/finally/rejection classification; uncaptured arrow receivers, async
  stacks and separate Worker targets are not complete. Expanding exception
  metadata requires scope discussion before implementation.
- Runtime bindings now preserve ID/name selectors, target native realms, report
  CDP Context IDs, and revoke saved callbacks on removal/disconnect/close.
  CNO-created Contexts install unscoped bindings during TJS_NewAppInternal
  before the Context is returned; compile hooks and debug safepoints remain
  fallback paths for Contexts created elsewhere. Contexts created directly by
  external QuickJS users still need a universal engine lifecycle hook, which
  requires a separate scope discussion. Runtime.queryObjects supports
  deduplicated retained descendants, target-realm Arrays and application adapters;
  heap-wide native enumeration remains unavailable and needs a separate GC/API
  design discussion before implementation.
- Linux SQPOLL now preserves blocking one-way FIFO opens and supports targeted
  interruption through the fork's loop-thread `uv_fs_interrupt_open()`. The
  request and its cancel command share one lifetime; only the original result
  confirms completion. The direct watchdog test no longer skips on `UV_EBUSY`.
  It verifies both directions, isolation, CQ saturation and retry, nonblocking
  opens and callback-time request reuse. It passes 20 serial runs on Alpine
  7.3.8-0-lts. Twelve native tests pass three times each, 109 Worker/FsFile/Bun
  cases and 10 focused CI checks pass. CNO still selects the interruptible
  POSIX pool; this does not change the general `uv_cancel()` contract.
- POSIX pool workers now publish the interrupt target before releasing the
  dequeue lock. A failed queued cancellation can no longer race a missing
  active thread during Worker teardown. The Linux regression stops the worker
  at unlock and requires a single interrupt attempt; the old code fails there.
  Nine native tests pass three serial runs each, both staged Worker and FsFile
  files pass, and 10 focused CI checks pass locally on Alpine/musl.

## Maintenance update (2026-12-30)

- Worker pipes now notify terminal closure after queued messages for resets,
  truncated frames and invalid frames as well as clean EOF. Late close listeners
  retain the terminal error; recoverable clone errors remain nonterminal. Node
  workers use failure as the abnormal-close fallback without replacing reported
  exit codes. The native regression drains the valid frame before injecting
  terminal input; it fails against the old transport and passes three serial
  runs after the fix. A 150-exit stress probe and four public Worker files (122
  cases) pass. Root/CNO type checks and 10 focused CI checks pass locally.
  Validation is Linux/musl only, with the deterministic socket-reset case
  Linux-only; remote CI and other platforms remain unverified.
- Added a watchdog-backed Linux SQPOLL probe for a plain `uv_fs_open()` FIFO
  request that stays on the io_uring path (`work_req.done == NULL`). On this
  Alpine kernel (`7.3.8-0-lts`), the request remains in flight but
  `uv_cancel()` returns `UV_EBUSY` from `IORING_REGISTER_SYNC_CANCEL` with an
  `ENOENT` match result; the probe wakes the peer, cleans the request and is
  reported as an explicit CTest skip rather than a false pass. This does not
  claim direct io_uring FIFO cancellation; POSIX CNO asyncfs still deliberately
  selects the interruptible thread pool. The watchdog lane is in Linux CI for
  kernels where the cancellation contract is available.
- FIFO cancellation now recovers its own interrupt reservation when another
  thread forks during signal-handler installation or before pool publication.
  Linux wraps the two native publication boundaries in the existing conflict
  test; the old implementation fails and the fixed one passes. Portable lanes
  also fork initialized pools, rearm inherited loops, preserve occupied signal
  delivery and verify parent reuse after child shutdown. Ten native CTests pass
  three serial runs each; the Worker file (52 cases), REPL/signal pair (7 cases)
  and 10 focused CI checks pass. A combined run had one Worker natural-exit
  timeout; isolated and full-file retries pass. The first REPL attempt omitted
  the staged OXC extension; copying it alongside the binary restores the test.
  This is Linux/musl evidence, not remote CI or cross-platform acceptance.
- Open interruption now selects another unclaimed signal when the preferred
  signal already has a native handler or libuv watcher. Linux searches available
  realtime signals; other POSIX systems try `SIGUSR1` after `SIGUSR2`. Existing
  handlers/watchers retain their delivery, and the selected reservation is
  reused during pool initialization. The old archive fails the native-handler
  conflict regression;
  The eight-test Linux cancellation group passes two serial runs, including
  real asyncfs teardown and SQPOLL; the direct ring lane is an explicit skip on
  this kernel, and the exhaustion lane also passes three extra serial runs.
  Rebuilt Worker/filesystem files pass 3/3 (105 cases), and 10 focused CI
  checks pass. Native workflows and Linux release gates include conflict,
  exhaustion and the watchdog ring probe. Linux now occupies every realtime signal
  before pool initialization and verifies reader/writer teardown through the
  unchanged-FIFO peer-open fallback. Signal-free fallback after unlink or
  replacement, glibc and macOS/BSD execution remain unverified; the general
  FIFO teardown item remains open.
- HTTP/1 request/response head limits now count exact wire bytes, including
  whitespace, empty values, delimiters and split methods, without charging body
  or tunnel bytes. CONNECT buffering is bounded before accumulation; leading
  empty lines cannot disable limits. Gzip supports concatenated members across
  chunk boundaries with one output budget, and socket read modes reject overlap.
  The refreshed focused group passes 11/11 files; native parser cases pass 8/8,
  native H2/protocol checks pass 2/2, and root/CNO/HTTP type checks pass locally.
  These Linux/musl results do not establish remote CI or other-platform parity.
- POSIX thread-pool open interruption now reserves Linux's internal realtime
  signal or `SIGUSR2` on other POSIX systems, subject to the existing signal
  availability and lock-free requirements. A new Unix CTest interrupts FIFO
  reader/writer opens and then verifies a normal rendezvous on the reused pool;
  the non-Windows native workflow builds and runs it. Local Linux/musl CTest
  passes five serial runs. That portable test exercises asynchronous open
  cancellation but cannot prove the kernel syscall was entered before signal
  delivery on every platform; the more specific `/proc` syscall-entry proof
  remains Linux-only. Signal exhaustion covers Linux's unchanged-FIFO fallback;
  signal-free cancellation after path replacement, glibc, macOS/BSD execution
  and broader pathname-replacement cancellation still need validation, so the
  Worker teardown item below remains open.
- Unix targeted signal ingress now retains a coalesced delivery when the loop
  signal pipe is full, keeping suspended Evaluation cancellation from losing
  its loop-side notification. Pending state uses existing private handle slots;
  stop/close balance counters, and fork resets/rebuilds under the signal lock.
  The old implementation fails the overflow regression. Final native overflow
  and Evaluation targets pass three serial runs each, including repeated
  ingress, stop/restart, real child fork and pending close. Rebuilt staged
  REPL/signal files pass 2/2 (7 cases), and 10 focused CI checks pass. CI now
  gates the native regression on non-Windows platforms; macOS/BSD and remote
  CI execution remain unverified by this Linux/musl validation.
- Windows filesystem watcher recursion now survives IOCP rearming and a
  recursive→nonrecursive restart: it stores the public start option separately
  from `UV_HANDLE_ACTIVE` (`4`). The Windows native regression covers
  nonrecursive, recursive and restarted nonrecursive delivery. Windows libuv
  plus the complete native regression translation unit compile with MinGW;
  the existing native watcher gate still runs on every CI platform. Wine 11.21
  did not deliver the recursive event for a pre-existing nested directory. A
  temporary Wine `ReadDirectoryChangesW` interception forwarded real requests
  and proved six before/after rearm values (the old source mis-submits twice;
  fixed source passes three serial runs). Linux watcher tests pass three serial
  runs; public fs-watch files pass 2/2 (30 cases), and 10 focused CI checks pass.
  Native Windows runtime acceptance remains outstanding; the Wine argument
  probe is not claimed as Windows subtree-delivery acceptance.
- Linux asynchronous open now scopes the reserved interrupt signal to its
  operation and restores the pool worker's prior mask. Earlier work callbacks
  can no longer force FIFO teardown onto pathname wakeup by blocking that signal.
  The native regression fails against the previous libuv archive and passes
  restrictive reader/writer opens across unchanged, unlinked and replaced paths,
  checking descriptor cleanup, mask restoration and successful/failed open reuse.
  Native asyncfs/worker/FIFO/evaluation targets pass three serial runs each; the
  rebuilt staged Worker/filesystem group passes 4/4 files (88 cases), and 10
  focused CI checks pass. Validation is Linux/musl only; the broader POSIX/backend
  cancellation item remains open.
- POSIX PTY and raw-fork children now use fork-owned libuv process adoption
  instead of 10 ms exit polling. Deferred initial reaping preserves UV_RUN_ONCE
  responsiveness; cached status supports mixed ordinary/PTY waitSync reentry.
  Terminal ECHILD rejects once without retrying a possibly reused PID, and
  close/teardown transfer reap ownership explicitly. Native adoption, runtime
  and usage targets pass three serial runs each on Linux/musl; the rebuilt
  staged process/timer group passes 6/6 files (122 cases), and 10 focused CI
  checks pass. Native CI now gates adoption on non-Windows platforms. macOS/BSD
  execution remains unverified; Windows ConPTY retains its existing timer.
- Windows child resource capture now runs before libuv closes the process
  handle. Normal async exit, waitSync, ConPTY and sync spawn share the same
  duration/RSS conversion; failed queries do not publish partial async usage.
  A portable native usage gate now runs on every native CI platform and covers
  independent child snapshots, callback-time availability and rejected capture
  registration. Linux native usage/lifecycle tests pass three serial runs; the
  staged process group passes 4/4 files, with the final Bun/PTY pair rerun after
  extending Windows readiness and waitSync coverage. Root type-check and 12
  focused CI checks pass. Windows execution, including ConPTY, remains unverified
  locally; these results are not cross-platform acceptance or a remote CI run.
- Nonrecursive Linux directory watchers now retire their subscription when the
  watched root moves or is removed, preventing old-inode events from being
  reported under a replaced pathname. Child changes and single-file inode
  watching remain unchanged. The staged watcher pair passes 2/2 files (30
  cases), the real-root regression fails before the fix, and root/cno type
  checks pass. This does not add automatic root recreation or non-Linux parity.
- Linux inotify queue overflow now notifies detailed subscriptions without
  changing legacy listeners or delivering old notices to restarted/new handles.
  Deno coalesces recovery, rebuilds configured roots and recursive descendants,
  and yields `{ kind: 'other', paths: [], flag: 'rescan' }`; registration failures
  reject iteration rather than silently claiming recovery. Native injection
  coverage passes three serial runs, the staged watcher pair passes 2/2 files
  (29 cases), and root/cno type-checks pass. A real local 16,384-event kernel
  queue overflow also produces the notice and resumes discovered-descendant
  events while suppressing stale moved-out subscriptions. This does not provide
  lost-event replay, rename pairing or non-Linux overflow acceptance.
- Linux file watchers now opt into fork-owned event details without changing
  legacy Node callbacks, handle size, or shared-inode listener behavior. Deno
  watchers retain historical create/modify/remove kinds after delayed dispatch,
  report separate move endpoints, and replace stale recursive subscriptions.
  Rebuilt watcher files pass 2/2 (29 cases); the native watcher lifecycle target
  passes three serial runs, including restart reset, loop-fork rearm, SELF
  mapping and callback-driven close. Root/cno type-checks and 27 focused CI
  cases pass (one skip). CI now runs native watcher lifecycle on every native
  platform. Detailed events remain Linux-only; non-Linux execution, real child
  fork acceptance, rename pairing and lossless delivery are unverified.
- Fork-owned child resource capture now retains per-process wait4 statistics
  before libuv exit callbacks, without changing the ordinary reaping owner.
  Native async/sync waits, PTY and raw-fork children expose stable fresh
  snapshots; Bun async resourceUsage no longer always returns undefined, and
  Bun sync/async peak RSS is converted from native KiB to bytes. The native
  process test passes three serial runs; Bun/process/PTY/Deno command files
  pass 6/6 (104 cases), root/cno type-checks pass, and Linux CI now runs the
  native process lifecycle target. Windows async usage remains unavailable;
  macOS/BSD execution and exact Bun 1.4.4 differential acceptance are unverified.
  The focused CI checks pass 27 cases with one skip; the broader CI unit group
  is blocked locally by missing bash/zip tools, not established as passing.
- HTTP request chunks now reject invalid values before committing output, accept
  foreign Uint8Array views, and treat null/undefined end chunks as empty. Early
  header flushing selects streaming synchronously, preventing immediate end
  from racing a buffered request. Refreshed adapter/client lifecycle and
  HTTPS/request-backpressure files pass 4/4; root/cno type-checks pass.
- Buffer backing identity, strict H1 request framing, H1/H2 response-head
  snapshots, unread H2 connection credit, and physical DATA completion pass the
  rebuilt H2-enabled focused group, 11/11 files. The additional stream backing
  group passes 3/3. These local results do not establish Windows/macOS parity.
- Fork-owned `uv_fs_interrupt_open()` and `uv_fs_open_is_pending()` now own
  async-open/backend checks; circu.js no longer inspects libuv's private work
  callbacks. Signal ingress no longer performs lazy environment lookup or stdio
  tracing. Focused native evaluation/worker/asyncfs/FIFO tests pass 4/4; the FIFO
  regression also exercises the one-second interrupt deadline and pool reuse.
- Rebuilt staged REPL and Web writable bridge files pass 2/2 (13 cases), and
  the blocked-FIFO Worker regression passes. CI now runs native Evaluation tests
  on every native platform and Linux-only FIFO tests; Windows/macOS execution
  is not established by this local Alpine/musl run.
- Real runtime teardown now covers the one-second interrupt timeout with the
  reserved signal blocked on the sole pool thread. Reader/writer opens are
  verified inside the syscall before teardown; unchanged permissive FIFO paths
  rendezvous through the fallback, release both descriptors, and leave the
  thread reusable. The native file passes three serial repetitions. Unlinked
  or replaced paths, restrictive permissions during fallback, glibc, non-Linux
  POSIX, and io_uring are not covered by this timeout result.

## Maintenance update (2026-12-29)

- REPL SIGINT now keeps targeted evaluation cancellation debounce separate from
  idle double-press handling and ignores stale targeted delivery after an
  evaluation has ended. The staged `tests/cts/cli-repl-sigint.test.ts` file
  passes 4/4, including a regression where the first idle Ctrl+C after a busy
  evaluation must not exit the process.
- Deno `UnsafeCallback` buffer results now retain the temporary native pointer
  owner created by `ffi.unsafe.pointerOf()`, rather than only retaining the
  source view. The focused `tests/deno/ffi-pointer.test.ts` file passes 17/17;
  its new regression verifies GC cannot detach a buffer while the native result
  pointer remains live.
- Exposed native FFI callback pointers now keep a native-only zero-return thunk
  after the JS callback is collected, preventing delayed calls from entering
  freed QuickJS state. Unexposed callbacks still release their closure; exposed
  closures remain process-lifetime because native consumers have no unregister
  signal. A fresh standalone native build passes the complete `ffi.js` suite
  and the isolated delayed-call regression on Linux x86_64.
- `cno task --eval` now executes in the invocation directory (or explicit
  `--cwd`) even when task discovery finds a parent project configuration. The
  focused `tests/cts/task-shell.test.ts` file passes 1/1 with nested-directory
  and explicit-cwd regressions.
- CTS loader scans now reuse source analysis safely, preserve generated JSX
  edges in packs, and expose OXC runtime-export facts with collision fallback.
  Sucrase, CTS, and OXC were committed in dependency order; OXC Rust tests pass
  91/91, a clean staged native rebuild completed, the focused CNO group passed
  7/7, and the Node-hosted cache-analysis test passed 1/1.
- Recent HTTP/HTTPS response cleanup, Bun MIME generation, and worker endpoint
  lifecycle commits pass the refreshed staged focused suite: Bun MIME,
  Node HTTP client/pending-response/framing, HTTPS, and worker files pass 7/7.
- REPL raw input now feeds bytes directly to the editor instead of allocating a
  one-byte subarray for each character; the Node-hosted lifecycle file passes
  13/13.
- After rebuilding the staged binary for the bounded zlib changes, the zlib
  info/bytesWritten/maxOutputLength file and HTTP core framing/codec file pass
  2/2; the earlier stale-binary zlib failure is not reproducible.
- SQLite lazy cursor lifecycle and invalidation coverage now passes the focused
  `tests/node/sqlite.test.ts` file 1/1 after rebuilding circu.js, cno, and the
  staged setup sources. Coverage includes duplicate columns, reentrant
  execution, BigInt/return-array mutations, reset, filename lookup, and
  outstanding iterator closure.
- Node SQLite sessions now export changesets and patchsets and apply them with
  table filters and conflict callbacks when the linked SQLite build exposes
  the session extension. The native feature probe is enabled on this host; the
  isolated native session case and refreshed `tests/node/sqlite.test.ts` pass,
  and root/cno type-checks pass. Unsupported builds remain fail-closed with
  `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`.
- Linux libuv thread-pool FIFO interruption now waits for the work callback to
  finish and re-sends the reserved signal across the pre-open race. CNO skips
  path-based wakeup only after worker completion is confirmed. The native race
  test passes 20 serial runs and the full Worker file passes; glibc, io_uring,
  non-Linux POSIX, and the one-second fallback timeout remain unverified.
- HTTP/2 now applies manual inbound window credit only as request bytes are
  consumed, serializes outbound DATA with frame-length acknowledgements, and
  bounds each stream's queued output at 1 MiB. H2-enabled Release validation
  passes the native flow, truncation, server, transport-cleanup, backpressure,
  lifecycle, and HTTPS buckets; the large-response and unread-upload regressions
  exercise real sockets. H2 remains dependent on the embedded nghttp2 build.
- HTTPS request parsing now returns 431 before dispatch when header bytes or
  explicit header counts exceed limits, writes the status over TLS before
  closing, and keeps Node's default null property with its ~1000-field parser
  boundary. The focused HTTPS file passes after refreshing setup sources and
  the cno type-check passes.
- Console-format and TTY probe cleanup preserves the Node parity cases while
  removing redundant temporary subprocess fixtures; the focused pair passes
  2/2.
- Native child-process sync budgets and timeout ownership now pass the focused
  Node files together with Bun script/exec coverage, 3/3 after refreshing
  setup-managed sources.
- CTS prepared-module commits now share one transactional build path and the
  obsolete internal/node interop bridge files are removed; `pnpm --dir cts run
  type-check` passes after the cleanup.
- Internal task pipelines now start stages together and stream through bounded
  pumps instead of buffering complete outputs. Bun streaming/backpressure and
  early-consumer-close cases pass in `cli-scripts.test.ts` 1/1; the shared
  ordinary task-shell file also passes 1/1.
- CTS now exposes module result slots as an interface and removes the obsolete
  mutable implementation; CTS type-check passes after the refactor. The sync
  timeout fixture also avoids cold-module startup noise and passes 1/1.
- `node:url` now overlays the pinned Unicode 18 UTS #46 delta used by the Node
  Ada baseline, filtered through Node 26.15.0 / Ada 4.1.1 so Unicode 18 `valid`
  entries that Ada rejects are not admitted. Web `URL` keeps the existing
  Unicode 17 table. The generated overlay matches Node's ASCII and Unicode
  outputs for all 12,970 code points in the Unicode 18 delta; Node edge and
  Web URL regression files pass 2/2. This does not claim parity for every
  multi-code-point/contextual IDNA case.

## Heimdall Migration Compatibility (2026-12-28)

- Historical report for staged Linux CNO 2.0.2 / CTS `4c28331ae2ad`: an old run
  created a project lock with `CTS_CACHE_DIR` pointing at cache A, then used an
  empty cache B with `--cached-only --no-lock cache`. The old run could report
  success even though `run` failed to resolve `marked@15.0.12`. A current
  regression with the correct project cwd confirms that both `cache` and `run`
  return 1 and report the missing package. Keep the boundary test when changing
  CTS cache or lock behavior.
- The earlier automatic JSX fallback reproducer is no longer failing on this
  staging: `cno --no-oxc --no-lock --disable-cache --cached-only run main.tsx`
  with `jsx: react-jsx`, `jsxImportSource: react` and local `react/jsx-runtime`
  mappings prints `div=foo`. Heimdall's no-OXC smoke also passes. Keep this
  marked resolved for CTS `4c28331ae2ad`; it predates current compatibility.

## Maintenance update (2026-12-28)

- Node util.parseArgs now derives omitted args from the runtime argument
  surface, handles eval/print argv offsets, and preserves the documented option
  getter order. Short option groups were compared with Node 26 and needed no
  further rewrite.
- Transferred MessagePort clones no longer inherit the source endpoint's started
  state. The receiving side starts dispatch after installing a handler,
  preserving queued messages without flushing them before ownership is ready.
- POSIX fs.glob treats backslashes as path separators, matching Node 26 for
  literal, wildcard, and globstar patterns. The regression covers both sync and
  async glob paths.
- A 500-module, 1,990-edge CTS DAG profile found Sucrase import/runtime analysis
  at roughly half of evaluation time; graph commit, native compile, and native
  evaluation were minor. Unchanged JavaScript fallback scans now defer syntax
  validation for plain sources, while candidate-bearing sources retain strict
  parsing and runtime-export analysis.
- Cached-only scans now have a cross-cache regression: a project lock produced
  with cache A cannot make a cache B scan succeed when the package is absent.
- Fresh serial staged validation passed the complete Node, CTS, and Bun buckets:
  Node 201/201, CTS 104/104, and Bun 83/83. CTS used a 120-second child
  timeout to avoid the earlier load-sensitive CLI timeout false negative.

- `Deno.inspect()` now avoids invoking nested own `length` getters during width
  estimation. Same- and cross-realm tests cover default suppression and one call
  when `{ getters: true }` is requested.
- A controlled scan-only profile of Playwright `coreBundle.js` (3,626,940
  bytes) measured OXC cold/warm scans at 150.86/142.35 ms and Sucrase fallback
  at 9.39/9.45 s; capture transform took about 4.14 ms. A decomposed fallback
  run spent 7.95-9.56 s parsing, 0.68-0.75 s extracting imports, and
  0.76-0.78 s analyzing runtime exports. That checkpoint could not execute the
  bundle because external packages were missing; a later staged graph run is
  recorded in the Dec 29 update.
- Candidate-bearing fallback sources still use Sucrase full parsing with token
  roles and scopes required for ordered imports, shadowed `require`, runtime-export
  analysis, and strict syntax validation. Plain unchanged JavaScript can defer
  scanner validation to native module compilation when no candidate is present;
  a broader dedicated scanner mode still needs differential coverage.
- Parsed JavaScript with no `module`/`exports`/`eval` or escaped-identifier
  candidate now skips the separate runtime-export scope pass. Candidate-bearing
  sources retain full import discovery and syntax validation; plain unchanged
  sources can defer scanner validation to native module compilation.
- Plain JavaScript cold compilation now reuses import analysis for runtime
  export openness. The Sucrase path parses a module-export candidate once
  instead of twice; OXC reports it from the dependency scan so no second
  Sucrase parse is needed. Collision-sensitive cases retain the full scope
  analysis. The isolated parser-count test covers both paths. A 3.63 MB
  `V4Runtime.prepare()` replay dropped instrumented Sucrase parses from one to
  zero; one-shot prepare samples were 8.79s before and 2.59s after. These are
  single runs; that checkpoint did not profile Playwright's full graph.
- An experimental POSIX FIFO-open cancellation path passed the worker teardown
  regression on Alpine/musl 1.2.6 and preserved the existing FIFO rendezvous
  test, but it created one native thread per `Deno.open()` (about 50 µs extra per
  regular-file open in a local 1,000-open sample). I withdrew it: this host has
  no glibc runtime, so the known glibc 2.36 successful-open cancellation race
  remains unverified and can leak a descriptor. The replacement teardown path
  below does not cancel a thread or add a thread to normal opens.
- Runtime teardown now tries `uv_cancel()` before holding an opposite
  nonblocking FIFO endpoint for an uncancelable open. The wake descriptor is
  close-on-exec. The corrected Worker regression explicitly requests read
  access in its reader case and passed five serial runs in each direction on
  the current Alpine/musl host; FIFO cwd and active-read tests also pass. This
  does not pin the FIFO inode: unlinking the path while `open()` is blocked
  leaves the syscall blocked, so keep the Worker-teardown item below open
  pending a safe design and supported-libc validation.

## Maintenance update (2026-12-29)

- Bun path FIFO cancellation now has a controlled late-open ownership
  regression. It holds a native handle after open completes but before the
  path stream receives it, cancels the stream, then verifies the late handle is
  closed exactly once. The staged test passed.
- The Worker FIFO regression now runs under `runWorkerProcess()` with a
  one-thread libuv pool and a hard child-process watchdog. It polls
  `/proc/self/task/<tid>/comm` and `syscall` to verify a `libuv-worker` has
  entered `openat` before calling synchronous `Worker.terminate()`. The
  normal-mode reader and writer cases passed five serial runs, and the complete
  staged `tests/webapi/worker.test.ts` file passed. The watchdog uses
  `SIGKILL` because synchronous `terminate()` cannot be bounded inside the
  child. The teardown helper still attempts its opposite endpoint only after
  `uv_cancel()` reports a running request, uses a close-on-exec descriptor,
  compares `fstat()` identity with the initial `stat()`, and checks thread-pool
  work state under `wq_mutex`. The path replacement/unlink race and glibc
  behavior remain unresolved; io_uring still lacks the thread-pool work-state
  signal.
- Single-threaded staged probes for a read-only `0400` reader, a write-only
  `0200` writer, and a reader whose FIFO was unlinked still hang until an
  external process kills the child. The bounded regression prevents these
  hangs from wedging the test runner but does not close those cases. Keep this
  open until rendezvous and teardown are both correct.
- A disposable native proof confirmed this Alpine/musl host permits a helper
  pthread to isolate its fd table with `unshare(CLONE_FILES)`, block in FIFO
  `open()`, then cancel and join; a successful reader/writer rendezvous also
  transferred its opened fd with `SCM_RIGHTS` after cancellation, with no parent
  fd-count increase. The `0400` reader and `0200` writer unlink cases canceled
  too. This is design evidence only, not a runtime fix; glibc, io_uring, path
  classification races, and ordinary-open overhead remain unverified.
- A second disposable POSIX self-exec proof used `posix_spawn`, verified the
  child entered the blocking `open`, then killed and reaped it. Read-only
  `0400` and write-only `0200` children remained cancellable after unlink; a
  successful reader/writer rendezvous transferred its fd through queued
  `SCM_RIGHTS` after child death. The parent fd count returned to baseline in
  all cases. This ran only on Alpine/musl and is not integrated into CNO.
- A disposable `/dev/null` C microbenchmark ran 200,000 open/close iterations
  across five samples. The guarded `stat` + nonblocking `open` + `fstat` + flag
  restore path measured 2.02x direct open/close, while `O_PATH` + `fstat` +
  proc-fd reopen measured 3.06x. These are local syscall-level ratios, not an
  end-to-end CNO profile, but show that inode pinning has a material ordinary
  file cost.
- A direct-thread prototype confirmed that a no-`SA_RESTART` realtime signal
  sent with `pthread_kill()` interrupts a verified blocked FIFO `open()` with
  `EINTR` on Alpine/musl. The integrated libuv path now reserves that signal and
  synchronizes worker identity; glibc and io_uring behavior remain unverified.
- The libuv thread-pool path now reserves one internal realtime signal through
  its signal registry, interrupts only the verified active `UV_FS_OPEN` worker,
  stops retrying that request's `EINTR`, and keeps ordinary queued cancellation
  unchanged. A focused native regression covers a blocked FIFO, queued cancel,
  regular-file worker reuse, and reserved-signal rejection; the four native
  asyncfs/worker runtime tests pass. The staged Worker regression now covers
  `0666` reader/writer plus `0400`/`0200` unlink cases in three serial runs.
- This is validated on Alpine/musl; glibc remains unverified. A dedicated
  io_uring probe confirmed the filesystem ring only with explicit SQPOLL
  configuration, but FIFO `openat` completed immediately there (reader got an
  fd and writer got `ENXIO`), so no blocking io_uring FIFO cancellation state
  exists to exercise on this kernel. CNO does not configure that SQPOLL lane;
  keep io_uring blocking-FIFO cancellation unverified rather than counting the
  thread-pool result as coverage.
- A no-OXC full-graph profile of a synthetic 500-module, 1,990-edge DAG ran
  three samples at 636, 731, and 642 ms (median 642 ms). Median `prepareSource`
  time was 342 ms, graph stage/commit 195 ms, and native evaluation 1.05 ms;
  `prefetchAsync` took 449 ms inclusive of preparation and dependency work.
  This measures the fallback path and is not a prediction for Playwright; the
  separate staged OXC run is recorded below.
- The same OXC DAG's prefetch median dropped from 171.1 ms to 142.7 ms after
  removing one promise microtask per static edge (samples: 165.6/171.1/183.1 ms
  before, 142.7/127.4/142.7 ms after). Total OXC graph median moved from about
  365 ms to 342 ms. A regression verifies synchronous resolver throws retain
  their identity while all static requests are still visited. The full CTS
  bucket passed 104/104 after the source change.
- On an alternating five-sample OXC comparison, transaction commit now binds
  native slots directly rather than constructing the public frozen edge
  snapshot. For a 500-module, 1,990-static-edge DAG, median commit fell from
  39.04 to 31.91 ms and full graph time from 356.61 to 342.28 ms. With 6,000
  deferred edges added, commit fell from 60.53 to 36.44 ms and graph time from
  612.02 to 576.50 ms. An isolated graph probe covered rollback and retry,
  repeated occurrences, shared targets, and unknown/deferred requests.
- ASCII and US-ASCII encoding now uses a code-point fallback when platform
  iconv does not report unrepresentable output consistently. GBK and CP936
  retain native conversion where available, with a checked GBK mapping fallback
  and whole-code-point `encodeInto()` writes. The staged circu.js text suite
  passes all 35 cases, including CP936 Euro mappings and short-buffer boundaries;
  Windows execution remains unverified.
- A fresh three-sample comparison of the same DAG with the staged `oxc.so`
  measured fallback totals at 650/760/796 ms and OXC totals at 352/365/428 ms
  (medians 760 ms and 365 ms). Median `prepareSource` was about 371 ms fallback
  versus 44 ms with OXC; native evaluation stayed near 1 ms. In the OXC graph
  edge breakdown, staged-target connects issued 1,990 `graph.get()` calls.
  Skipping that lookup only when the transaction already owns the identical
  staged target reduced calls to 4,992 total and connect median from 49.3 ms to
  42.0 ms across three samples. The committed-target ownership check remains.
- `appendPathPart()` now applies its drive-root join rule only on Windows.
  POSIX recursive parents previously transformed `A:/nested` into `A:nested`;
  the new regression failed before the change and the complete
  `tests/cts/runtime-utils.test.ts` file passes after it. Bun `which`'s isolated
  13-case unit suite also passes against the shared path helper.
- Fresh staged `fs-file`, `fs-watch-upstream-compat`, and Web Storage runs pass
  3/3 files, confirming the async-open, watchFs, and initialization-retry
  behavior in the current binary.
- The cached global-bin fallback now has a direct resolver regression across
  unscoped and scoped packages, verifying semantic-version selection without
  being short-circuited by `npm:<bin>` lookup. The full `lock-bin` file passes.
- After `build/stage/cno setup` refreshed setup-managed sources, the complete
  serial Node (201 files), CTS (104 files), and Bun (83 files) buckets all
  passed. The first Node run was invalid because it used stale polyfills; do not
  treat its failures as current regressions.
- A fresh root, CNO, and CTS type check passed after the staged rebuild. The
  updated staged binary then passed all 105 CTS test files in five serial
  batches, the task-shell file, and three Inspector evaluation/lifetime files.
- Sucrase import analysis now preserves ordered requests, `bun:bundle` feature
  detection, and runtime-export scope facts from one parsed file. The fallback
  scanner recognizes parenthesized literals and erased TypeScript assertion,
  `satisfies`, and non-null wrappers; OXC parity covers call spans and unknown
  expressions. Focused request, transform, and Bun feature tests pass.
- A staged OXC run loaded the real Playwright package entry and evaluated its
  browser exports in 2.749 s. It linked 215 graph records and 1,187 edges;
  instrumented capture took 147 ms for `coreBundle.js` and 155 ms for
  `utilsBundle.js`, and all 32 graph transactions were collected. This is one
  cached-worktree sample, not an uncached resolver benchmark.
- A combined staged run passed 113 of 116 requested files. Its three failures
  came from placing test `TMPDIR` under the checkout, which made temporary
  projects inherit the repository manifest. Rerunning the three affected files
  with an owned `/home/iz/.cache` temp directory passed 3/3; no code change was
  needed for those results.
- Node stream, WASI, and worker-lifetime test fixtures now remove temp roots in
  `finally`. Cleaned 56 stale fixture directories and 20 older CNO test/experiment
  temp entries from `/tmp`; the four focused files pass together and leave no
  matching directories.

## Maintenance update (2026-12-21)

- Follow-up Node 24/26 parity work now covers fs.copyFile mode truncation and
  range validation, lazy Stats date accessors, and HTTP headersTimeout. The
  HTTP core starts an absolute header deadline on first request bytes, clears
  it after headers complete, preserves request-body timeouts, handles idle
  keep-alive sockets, and emits ERR_HTTP_REQUEST_TIMEOUT through Node's
  clientError path. Defaults follow Node's min(requestTimeout, 60s) rule.
- Bun 1.5 compatibility now covers Bun.inspect layout, sorted, colors, and
  compact options; Bun.serve binding, environment port precedence, status text,
  and non-enumerable server state; and WebSocket backpressure/drain behavior.
  The pinned Bun 1.4.4 metadata and Bun.file().stat shape remain the baseline.
- Explicit runtime configuration now retains independent tsconfig.json and
  package.json settings while replacing only the selected Deno config. A
  relative --config path is normalized before --cwd changes the process
  directory. The unused task runtime config option was removed.
- Node resolver epoch invalidation now covers getInfo, relative imports from
  externally resolved Node modules, and lock precedence. Linked runtime module
  identities remain stable after a late resolver registration.
- Node HTTP/2 idle timers now reset on activity, survive graceful session drain,
  and expose stream setTimeout plus informational headers, trailers, final
  response flags, and raw headers. Focused protocol tests cover these paths.
- Bun.serve status normalization preserves the handler response and body stream.
  Response initiator call frames now use a non-enumerable symbol with a WeakMap
  fallback, so status proxies and frozen responses retain safe metadata access.
- The native WASM sidecar warning for @deno/loader is understood: WAMR's
  unconditional multi-module preflight lacks a module reader, while CTS host
  bindings still instantiate all 119 imports successfully. It remains a
  non-fatal performance/noise issue; do not add a JS module reader without a
  safe non-reentrant design.
- WAMR externref ownership now uses dense owner slots, deferred JS frees outside
  the WAMR lock, owner-scoped pending reclamation, and safe guest-call, start,
  table/global mutation, and deinstantiate boundaries. Focused low-level WASM
  regressions cover temporary refs, global replacement, shared provider tables,
  reentrant calls, and boxed-instance finalizer release. The owner-scoped API
  requires module instances to be quiescent; CNO currently enforces that for its
  host-call paths and does not share these instances across threads.

- Fixed task-launched cached binaries losing the project runtime config. The
  task runner now forwards the actual deno.json, deno.jsonc, package.json or
  explicit --config path to the child CNO invocation. runFile() loads an
  explicit config file from that path without falling back to the cached entry
  directory. This preserves project import maps, JSX settings, path aliases,
  base URLs and npm mode for package binaries.
- Added the Deno compatibility marker to process.versions.deno, sharing the
  Deno surface's version constant. Vite's Deno-aware config path can now keep
  mapped JSR imports when it runs inside CNO.
- cno/example/simpleblog no longer fails with an npm 404 for
  @fresh/plugin-vite; after setup and a fresh staged build, task dev reached
  Vite 7.3.8 ready in 17.7 seconds. A cold Fresh dependency graph is expensive,
  so keep a warm isolated cache for repeat HTTP startup checks.
- Added Node util.parseArgs argv defaults and option getter-order coverage,
  Bun 1.4.4 baseline version/revision, Bun file().stat() shape parity,
  fractional numeric stat milliseconds, and the Windows libuv environment-test
  signature fix. Focused Node, Bun, CTS config/task, and filesystem suites
  passed; root, CTS and CNO type checks passed.
- CTS now epochs Node builtin request cache keys when a public Node resolver is
  registered late. Sync and async successful-before-registration regressions
  pass without clearing unrelated module caches or lock state.
- Explicit --config reads now fail with the config path when the file is missing,
  malformed, or not a JSON object. Relative imports from an already-resolved
  external node: module retain their original source path after a later resolver
  registration, preserving published graph identity in both sync and async paths.

## Server migration handoff (2026-12-15)

Development paused for the server move. All agents have stopped. This section
summarizes the session so work can resume without the chat. Read `AGENTS.md`
and the Heimdall report immediately below before picking up a task.

### Preserve the workspace

Copy the working trees **and the root `.git/` directory**, including
`.git/modules/`, the nested `.git` files and untracked sources. A fresh clone,
a root patch or an archive of HEAD alone would lose work. In particular, the
three local `cno` commits are on a detached HEAD and the root still points to
`8222720`. Verify the copy before retiring the old server. Avoid resetting,
cleaning or updating submodules over the transferred worktrees.

| Repository | HEAD at pause | Local state |
| --- | --- | --- |
| Root `master` | `6f4102a5` | Task runner, JSX wiring, tests, this TODO and the advanced `cno` checkout. Preserve unrelated untracked `cno.json` and `cno.jsonl` separately from commits. |
| `cno` | `9c7d83f` detached | Uncommitted `src/deno/03_fopen.ts`, `src/node/util/mod.ts`, `src/bun/file.ts` and `src/bun/opened-file.ts`. |
| `cts` | `15f9a50` | JSX changes in config, types, standalone runtime, compiler options and transformer. |
| `cts/deps/sucrase` | `1107b6c` | Uncommitted `src/cno.ts` and `src/cnoCapture.ts`. |
| `circu.js` | `bbb6c07` | Existing changes in `deps/libuv` at `840404ce`, including untracked `include/uv/embedder.h`. Preserve independently. |
| `ext-oxc`, `http` | `0a3a6ce`, `8b94baa` | Clean at inspection. |

The inspected indexes were empty of staged changes. No root commit or push
was made for this batch. On the destination, compare the following output
with this snapshot and inspect any differences before continuing.

```sh
for repo in . cno cts cts/deps/sucrase circu.js circu.js/deps/libuv ext-oxc http; do
    echo "$repo"
    git -C "$repo" log -1 --oneline
    git -C "$repo" status --short --branch
    git -C "$repo" diff --cached --stat
done
git -C cno log --oneline 8222720..HEAD
```

### Maintenance direction

- Keep CNO focused on real library workloads and observable behavior. Leave
  type checking, formatting and linting to development tools. Skip legacy API
  coverage for its own sake and KV data migration. Use Node 24/26, Bun 1.4.x
  and Deno as behavioral references where relevant.
- Keep CTS v4 small and independently usable. Its unified QuickJS module graph
  supports `import`, `require`, static exports and lexical `module.exports`
  together. Avoid format detection and wrapper execution. Keep project cache,
  package installation, tasks and JSPACK construction in the CLI. See
  `docs/cts-v4.md` for graph, export and lifecycle invariants.
- Prioritize root causes, compact code and numeric internal enums. Use agents
  for separate tasks and independent review before landing a batch. Keep
  syntax and lowering tests in Sucrase or `ext-oxc`, and loader integration
  tests in `tests/cts`. Stage-3 decorators have independent implementations.
  Parser support alone does not establish runtime parity.
- Keep TODO and handoffs in English. Commit focused changes from dependencies
  outward, including the matching gitlinks and tests. Include these notes with
  related work. Check that nested commits are available upstream before pushing
  parent references. The previous host's optional proxy used port `7897`.

### Resume queue

1. **Automatic JSX for Heimdall — resolved.** The Dec 28 staged no-OXC
   automatic-runtime case, worker/config coverage, and Heimdall smoke are
   recorded above. Reopen only for a new failing case.
2. **Node `util.parseArgs` — resolved.** Defaults, eval/print argv offsets,
   getter order, and short-option groups were compared with Node 26 and covered
   by `tests/node/util.test.ts`; see the Dec 28 maintenance update above.
3. **Bun FIFO read cancellation — resolved for the path-stream contract.** The
   active-read cancellation and controlled late-open close-once regression now
   pass in the staged runtime. This does not cover the separate Deno Worker
   FIFO-open teardown limitation below.
4. **Historical review queue — superseded.** The old `cno` commits `0d29754`,
   `034edb9`, and `9c7d83f` match the current-history successors `72ee3f9`,
   `78aeda8`, and `fe6fcb6` in their respective files; all three successors
   are ancestors of the checked-out `e52907c`, which is also the root gitlink.
   Do not cherry-pick the old commits. The POSIX `appendPathPart` defect and
   direct task SIGTERM assertion are fixed and tested above. General shell
   process trees remain out of scope; current dirty edits still need a focused
   review before publication.
5. **Follow-up findings.** `Deno.inspect()` accessor ownership now has
   same- and cross-realm regressions (see the Dec 28 update). Full graph link
   and evaluation profiling exists for the synthetic DAG and a real Playwright
   package run (see the Dec 29 update); uncached resolver performance remains
   unmeasured. The page-owned ESM and nested-scroll snapshot issues below
   belong to eview, not this repository.

### Validation on the new host

The new host has 16 GB RAM. Start with one local build and serial focused
tests. Use a fresh build directory if the previous CMake cache embeds old
paths. Keep disposable caches under the workspace. Reinstall dependencies
with `pnpm install` as needed. The old host used Node 24.22.3, Node 26.15.0,
Bun 1.4.5 and Deno 2.9.8. Local oracle binaries under `build/` are replaceable.

```sh
cmake -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --target cno -j1
cache="$PWD/build/migration-check/cache"
build/stage/cno --cache-dir="$cache" setup
build/stage/cno --cache-dir="$cache" --no-lock --disable-cache test --concurrency=1 \
  tests/cts/config-resolver.test.ts tests/cts/transform-fallback.test.ts \
  tests/cts/worker-runtime-config.test.ts tests/node/util.test.ts
build/stage/cno --cache-dir="$cache" --no-lock --disable-cache test --concurrency=1 \
  tests/bun/file.test.ts --filter='path FIFO stream cancellation'
node --test tests/bun/opened-file-unit.test.mjs
```

Check that the OXC extension actually loads for the native comparison.
Refresh `setup` after Node/Bun edits and rebuild after CLI, CTS, Web, Deno or
native edits. Earlier staged runs passed task-shell, fs-file, fs-watch upstream
compatibility, Deno surface parity, Node util and Web Storage. Root and `cno`
type checks passed at that earlier point. Those results predate the final
working trees. Recheck affected packages, including CTS, before committing.
No build or tests ran during the migration handoff.

## Heimdall compatibility report (2026-12-15)

Compatibility scope: follow Deno library APIs and observable behavior needed by
supported workloads. Do not chase full-surface or legacy parity as an end in
itself; keep unsupported boundaries explicit.

- [x] Honor automatic JSX with `--no-oxc`. The current staged CNO and Bun JSX
  suites pass automatic runtime lowering with
  `--no-oxc`, including local runtime mappings, workers, cache replay, and pack
  relocation. The prior `React is not defined` failure is no longer reproducible.

- [x] Retry Web Storage initialization after a transient failure. Failed
  initialization now finalizes partial state and closes the database before
  propagating the original error. The existing isolated storage test verifies
  that the same instance succeeds after the cause is removed.

- [ ] Let Worker teardown cancel POSIX FIFO opens across supported backends.
  `Deno.open()` uses `asyncfs.open()`, whose POSIX thread-pool path now chooses
  Linux's internal realtime signal or `SIGUSR2` on other POSIX systems to
  interrupt an active open. The loop-side teardown retries it until worker
  completion is confirmed, and async open temporarily unblocks the reserved
  signal even if earlier work changed the worker mask. A portable FIFO
  reader/writer cancellation and pool-reuse CTest passes five local Linux/musl
  runs; it does not prove that every platform entered the blocking syscall.
  Linux native coverage retains the check-to-open race and verifies teardown
  for 0400/0200 reader/writer FIFOs with unchanged, unlinked or replaced paths.
  Descriptor cleanup, restored signal masks and pool reuse pass without the
  rescue endpoint on Alpine/musl.
  POSIX async opens now explicitly select the fork's thread-pool entry point,
  including when an embedder enables SQPOLL. Separate native lanes verify that
  ordinary opens actually use io_uring while asyncfs retains thread-pool
  interruption; default and SQPOLL cancellation, path replacement and pool
  reuse each pass three serial local Linux/musl runs. CI includes the optional
  SQPOLL lane and skips it only when the ring backend is unavailable.
  All six related native targets pass three serial runs each. Rebuilt filesystem
  files pass 2/2 (52 cases), and the full Worker file passes all 52 cases. The
  termination regression separates startup from the join deadline and confirms
  that the busy exit listener was entered; the TLA regression now gates each
  timer behind explicit phase handshakes. Preferred-signal conflicts now select
  an unclaimed signal while retaining native handlers and libuv watchers;
  native conflict lanes pass three local serial runs. Fork coverage now includes
  initialized pools and two interrupted-initialization publication boundaries;
  the child reclaims its inherited reservation and the parent remains usable.
  Complete Linux realtime-signal exhaustion now has a native regression for
  same-path reader/writer teardown through the opposite-end FIFO fallback.
  A watchdog-backed direct io_uring FIFO test now verifies same-ring targeted
  interruption of both readers and writers on Linux/musl, including a busy
  completion queue and reusing a request from its callback. Signal-free pool
  cancellation after path unlink/replacement, timed-out pathname fallback,
  glibc and macOS/BSD execution are still unverified locally, so this is not
  yet a general cancellation guarantee. Release Linux
  CI now schedules this native group on x86_64 and
  arm64 glibc/musl targets when runtime tests are enabled; those remote results
  are pending. QEMU cross targets remain protocol-only.

- [x] Forward direct `SIGTERM` from `cno task` to its spawned runtime.
  `runTaskChild()` installs a SIGTERM guard, forwards to the direct child, and
  waits for the child status. A real staged `cno task` regression verifies that
  a leaf handles SIGTERM and the task exits cleanly; the direct-signal test
  verifies default termination reports status 143 rather than killing the task
  parent. Simple `cno` commands now bypass shell fallback so the task signal
  guard reaches the runtime directly. General shell pipelines still own their
  process trees, and process-group double delivery remains possible. A fresh
  staged build passed the focused task-shell regression and related checks.

- [x] Forward SIGTERM from Heimdall-style tasks to a CNO runtime. A real staged
  regression has `cno task serve` launch `cno --no-lock --cached-only run`
  directly; SIGTERM reaches the leaf, its handler runs, and the task waits for
  its clean exit. Nested general shell pipelines and non-CNO process trees
  remain outside this guarantee.

- [x] Preserve the call-time working directory for asynchronous `Deno.open()`.
  Resolve relative paths before submitting `asyncfs.open()` to libuv, avoiding
  a later `Deno.chdir()` changing which file a queued worker opens. A serial
  worker-pool regression queues a FIFO open, changes cwd, and confirms the
  following relative open still reads from the original directory.

- [x] Map `Deno.watchFs()` events for files and directories. Single-file
  watchers now retain the watched pathname, deletion events report `remove`,
  and recursive registration ignores symlinks to directories. Fork-owned Linux
  event details preserve queued create/modify/remove kinds independently of
  current path state; recursive replacement retires stale inode subscriptions.
  Move endpoints remain separate rename events rather than paired paths. Other
  backends retain the existing heuristic. Linux queue overflow now yields a
  rescan notice after rebuilding subscriptions; lossless delivery and
  cross-platform detailed-event parity are not established.

Heimdall targets under 100 MB of resident memory for the gateway and eview
desktop together. Track library compatibility and observable runtime behavior here.

- [ ] Load static ESM dependencies in the eview page realm through the same
  `ResourceProvider` as the entry module. With the local `build-webapi` host,
  serving `main.mjs` and importing `./dep.mjs` reaches the provider only for
  `main.mjs`, then attempts a network request for `dep.mjs`. A static `file:`
  import fails with `TypeError: module belongs to another context`. Heimdall's
  browser assets need a page-owned module graph. The eview script runner must
  await dependency preparation, bind each request in the page context and cancel
  pending loads on close. Keep the QuickJS context ownership check intact.
- 2026-12-28 Heimdall reproduced the same gap with CNO 2.0.2 / CTS
  `4c28331ae2ad`: a desktop page's `import(moduleUrl)` failed with
  `Cannot resolve "/admin/assets/plugins/newapi-setup.js"`, and the
  `ResourceProvider` saw only the initial console module. A dynamically inserted
  classic external script requested through the same provider succeeded. Heimdall
  now ships exact host-approved IIFE companions for native pages as a temporary
  compatibility path; this does not remove the need for page-owned ESM dependency
  loading in eview.
- 2026-12-29 Heimdall also verified the file-picker boundary on the same
  eview host: `HTMLInputElement.showPicker()` accepts only the trusted native
  click scope bound to that input. Synthetic `keydown` events do not create the
  scope, and calling `showPicker()` from a page keydown listener while canceling
  the native default prevents the keyboard activation click. Heimdall therefore
  keeps the real click path and documents keyboard/OS-picker acceptance as an
  eview platform gap instead of emulating it in page JavaScript.
- [x] Preserve the permission error when a Worker cannot import a file. An
  earlier staged CNO 1.1.0 build wrapped `Requires read access` in
  `Cannot resolve ...` for `import(fileURL)`. Rechecked with the current staged
  CNO 1.1.0 (`CTS d361cf772c17`), `tests/webapi/worker.test.ts` passes, including
  `Worker: deno permissions none denies host capabilities`. The denied access
  stays denied, and importing a parent-created Blob succeeds.
- [x] Preserve empty pathnames and `href` serialization for non-special URLs.
  An earlier staged CNO 1.1.0 build serialized
  `new URL("socks5://127.0.0.1:1080")` as
  `socks5://127.0.0.1:1080/` with pathname `/`. Rechecked with the current
  staged CNO 1.1.0 (`CTS d361cf772c17`), both CNO and Deno 2.9.8 preserve
  `socks5://127.0.0.1:1080` with an empty pathname. `tests/web/proxy-ssr.test.tsx`
  and the full Heimdall verification pass.
- [ ] Diagnose and handle detached nested scroll offsets during page snapshots.
  Native X11 desktop smoke reaches eview snapshot capture and intermittently
  fails with `PageSnapshotError::InvalidInput: invalid nested scroll state`.
  `page_snapshot_capture.cpp` collects only elements in the current document,
  while `page_view.cpp` filters saved nested offsets through
  `DocumentSession::contains`, which can still resolve detached nodes. A later
  run creates the context menu and sets `aria-expanded=true`, but eview reports
  a `0x0` bounding box after ten seconds. The exact offending node/offset was
  not captured, so add native trace or reject stale detached offsets before
  changing Heimdall scroll behavior. Diagnose the separate menu layout failure.

The staged Linux runtime passed the time zone, Ed25519, streaming fetch,
shutdown, HTTP/WebSocket routing and Worker regressions. Heimdall's calendar,
plugin host and isolated plugin tests passed, including parent Blob imports,
denied file imports and the idle watchdog. Windows ICU still needs a native run.

## Handoff Update (2026-12-11, Process Events And Bundle Profiling)

- `cno` commit `c7602cf` preserves Symbol identity in `process.emit()`. Root
  regression coverage checks distinct same-description Symbols, string-key
  isolation, and `once()` behavior. The focused test and full
  `tests/node/process.test.ts` passed after building the staged runtime and
  using an isolated lock directory; `pnpm --dir cno run type-check` passed.
- A phase probe of the 3.6 MB Playwright `coreBundle.js` found one native
  compilation per module and no duplicate CTS/Sucrase parse on the default
  zero-feature JavaScript path. Evaluation takes longer than compilation, but
  current instrumentation does not isolate the remaining cost. Keep this
  investigation open; profile QuickJS evaluation before proposing parser or
  compiler changes.

## Handoff Update (2026-12-10, Cache Scan Analysis Reuse)

Cache preparation now reuses workflow-local JavaScript source analysis when
language and source digests match, including the actual input after transform
hooks. Only zero-feature results qualify; TS/JSX, decorators, bundle intrinsics,
shebangs and malformed UTF-8 retain their existing compilation paths. Hints
contain requests and small metadata, never source buffers or parser tokens, and
are cleared before lifecycle rescans and after preparation.

An instrumented two-module integration test confirms cold no-OXC cache parsing
drops from four calls to two. A second explicit cache still scans both files and
restores two artifacts; warm evaluation restores both with zero parser calls.
The same test checks Unicode request ranges, duplicate import/require edges,
changed source and in-place hook mutation. Root and CTS type-checks passed; the
staged binary was rebuilt. Focused transform/artifact/OXC API, malformed UTF-8,
cache-command and native scanner checks passed. No full suite was run.

The large-bundle profile shows interpreter/token allocation cost without
evidence of runaway parser backtracking. A standalone no-OXC parse still takes
about ten seconds under QuickJS; this change removes proven duplicate cache
work and does not establish a general parser speedup.

## Handoff Update (2026-12-10, Sucrase Fallback Parse Reuse)

The Sucrase fallback now accepts a parser `File` supplied by CTS. CTS parses
transformable source once with the exact TS/JSX flags, extracts original import
requests before transformer metadata is mutated, and reuses that parse for code
generation and source-map capture. Byte capture falls back to the same path for
valid UTF-8 TypeScript/TSX/CTS, while malformed JavaScript bytes retain the
lossy string fallback and malformed TS-family bytes still fail with the UTF-8
diagnostic.

CTS also carries the pre-transform request list through capture results. The
compiler keeps OXC scanner precedence and uses the list only to map transformed
requests back to UTF-16 source occurrences. Shebang sources deliberately do not
reuse ranges whose offsets changed. The warm artifact guard now covers both
capture entry points.

### Commits And Validation

- Sucrase: `1107b6c` adds the optional parsed-file bridge.
- CTS: `e96ab62` reuses fallback parse metadata and adds Unicode, type-only,
  duplicate-request, TSX, and `.cts` occurrence coverage; `f68ca38` updates the
  Sucrase gitlink.
- Root tests update capture-byte fallback expectations and guard warm artifact
  runs against both transform and capture APIs.
- `pnpm --dir cts run type-check`, root `pnpm run type-check`, and
  `git diff --check` passed. Sucrase CNO entry/source-map tests passed 62/62.
  The staged runtime was rebuilt with `cmake --build build --target cno -j2`.
  Focused CTS transform, fallback, UTF-8, decorator-map, and analysis tests
  passed 5/5 files; the static cycle warm-artifact test passed 1/1.
- The checkout-root and default cache `cts.lock` schema-0 warnings remain
  unrelated local artifacts. The valid `nop/cts.lock` is schema 6; the old
  short warning is produced by a stale cno binary and does not justify relaxing
  the lock schema contract.
- A fresh instrumented no-OXC run without persistent artifacts completed the
  same package graph in about 40.27 seconds; `coreBundle.js` capture still took
  about 10.69 seconds. This is not a controlled before/after comparison. The
  parsed-file reuse targets fallback work for transformed TS-family modules;
  ordinary large JavaScript still requires one full parser pass, so the
  original large-bundle hot path remains open for separate parser optimization.

## Handoff Update (2026-12-10, Compiler Hot Path And Stream Validation)

The unified compiler now caches source-equality decisions during JavaScript
preparation and short-circuits identical string or byte-source references.
This removes repeated full-buffer comparisons from the large-source path without
changing source-occurrence mapping, transform-hook behavior, artifact keys, or
module identity. CTS commit `c899fc6` contains the focused optimization.

The staged runtime was rebuilt after the current cno stream and HTTP/2 changes.
`tests/node/stream-web.test.ts` passed all 8 cases, including Web Duplex
cancel/abort teardown and propagated Web-side errors. The HTTP/2 lifecycle file
passed all 13 cases. CTS type-check and `cts/tests/transform-analysis.test.ts`
passed all 4 cases. The checkout-root `cts.lock` schema-0 warning remains an
unrelated local artifact; no lock files were regenerated.

### Remaining Checks

- Keep the staged binary refreshed when validating nested cno source changes;
  setup is required for Node/Bun polyfill-only edits.
- The `coreBundle.js` scanner now has controlled OXC/fallback cold/warm data;
  separate native linking/evaluation profiling remains pending.

## Handoff Update (2026-12-09, Loader Build Fingerprint)

The CLI version output now includes a short CTS compiler fingerprint when the
runtime bundle provides one. This distinguishes builds that share the same CLI
package version but embed different CTS/Sucrase compiler sources. The full
fingerprint continues to key persistent compiler artifacts; the CLI exposes
only its first 12 hexadecimal characters for diagnostics.

The repeated `unsupported lock schema ...; regenerate it with cno cache`
warning was reproduced with the stale `build/stage/cno-ts-trim-batch105`
binary from the `nop` directory. The current staged binary reports the CTS
fingerprint and reads the existing `nop/cts.lock` (schema 6) without that
warning. `nop`'s normal Deno entry and its remote worker do not use that lock;
the actual user invocation remains unidentified. Keep strict schema checking:
schema 5 to 6 changed canonical module identity and is not safely readable as
schema 6. Do not delete or regenerate a valid lock merely to hide the warning;
identify and replace the actual stale executable first.

### Validation And Remaining Checks

- The focused staged version/help test passed 1/1, and root `pnpm run
  type-check` passed. `git diff --check` passed for the version change.
- The staged binary reports `cno 1.1.0 (CTS 7d672ce104ab)`. The former batch105
  binary reports only `cno 1.1.0` and reproduces the short schema warning.
- The test runner also warns that the checkout-root `cts.lock` has schema 0;
  this is separate from the valid schema-6 `nop/cts.lock`. No lock files were
  regenerated, no full suite was run, and no changes were pushed.
- If the warning is still observed, collect the exact command, `type -a cno`,
  resolved executable path, and `cno --version` output from that same shell.

## Handoff Update (2026-12-05, Node Bridge And Authoritative Targets)

The Node bridge now separates sandbox-safe loader mechanics from host-only
capabilities. The core bridge no longer requires Node path helpers, regular
expression intrinsics, `WeakMap`, or `Proxy`, while the application supplies a
host adapter for path lookup, cache reflection, and weak module identities.
Resolution captures are scoped to the exact parent object, so inspection calls
cannot alter execution conditions; ambiguous filenames that map to multiple
module identities now fail explicitly.

Authoritative filenames returned by `Module._resolveFilename` use a dedicated
CTS file-target canonicalizer. It preserves lock and npm identities, accepts
load-hook-provided source for missing file targets, and does not reapply import
maps, resolver hooks, or pack escape paths.

### Commits And Validation

- cno: `fdf827e` isolates host capabilities and repairs resolution capture
  ownership in the Node bridge.
- CTS: `5ee65c9` adds authoritative file-target canonicalization in the loader
  adapter and resolver.
- Root validation passed `pnpm run type-check`, `pnpm --dir cno run type-check`,
  `pnpm --dir cts run type-check`, and `cmake --build build --target cno -j2`.
  The focused Node module, Node hook, and CTS hook files passed 3/3; the
  evbus bridge and native sandbox checks passed 4/4; cycle guards and the Node
  main-module identity check passed. No full suite was run and nothing was
  pushed.
- The ordinary-file Node façade reports a filesystem `module.id`, while
  canonical `import.meta.url` and graph identities remain file URLs. Custom
  receiver IDs in `new Module(id)._compile()` remain a separate compatibility
  boundary.

## Handoff Update (2026-12-05, Runtime Edges And Analysis Reuse)

The unified compiler now prefetches only static imports. Dynamic imports and
require edges are recorded as deferred requests and resolve when executed, so
compiler preparation cannot cache a missing runtime-created file or invoke
user resolution hooks early. Application cache scans still traverse literal
runtime requests to prepare dependencies; they now clear filesystem discovery
misses on success or failure before execution resumes. This includes cached
missing package owners, while successful resolutions and lock state remain
authoritative. Unchanged JavaScript also reuses ordered OXC analysis requests;
the public ImportScanner fallback behavior remains unchanged, and byte sources
with a shebang do not reuse misaligned ranges.

### Commits And Validation

- CTS: `b89df43` defers runtime edges and reuses unchanged source-analysis
  requests. `6e802f4` retains source ranges in the scanner fallback fixture;
  `c18abf6` invalidates package-owner discovery with local resolution caches.
- Root integration, cache-scan cleanup, focused coverage, architecture docs,
  and this handoff are included in the same maintenance change. The root
  `cno`, `cts`, and `ext-oxc` gitlinks point to their reviewed local commits;
  nothing has been pushed.
- Root and CTS type-checks passed. `cmake --build build --target cno -j2`
  completed. After the final resolver change, the full
  `tests/cts/cli-stage.test.ts`, OXC API tests, cache-command and
  resolver-cache files passed; `node --test tests/cts/pack-command.test.mjs`
  also passed. After adding explicit pre-caching failure assertions,
  `--filter=runtime-written` passed; the CTS analysis-request fixture passed
  against the rebuilt staged binary.
- An isolated npm-identity probe copied
  `rebrowser-playwright-core@1.64.102` into a private cache. `cno cache` took
  17.52 seconds and reported 16 cached modules plus four non-fatal resolution
  errors. Running its package entry afterward took 2.85 seconds total, with
  `require()` completing in 2.482 seconds. The reported hours-long CPU stall
  was not reproduced; the probe does not establish the exact user's project
  configuration or cache state.
- The four cache-scan misses were two private `chromium-bidi` subpaths and two
  optional `kerberos` native binaries. They remained deferred runtime requests;
  the package entry loaded successfully without resolving them.
- Follow-up review reproduced two remaining `--precache` failures: a newly
  written dynamic-import target hit the scan's file miss, and a newly written
  package `imports` entry hit a cached missing package owner. Both are fixed at
  the scan/resolver ownership boundaries. The existing CLI test now covers
  plain, precache, and reload execution in separate directories, with cold and
  warm runs, direct require/import, package imports, and indirect dependencies.
  It also rejects swallowed pre-caching failures as a false success.

### Remaining Checks

1. If the user's actual project still stalls, compare its `cno cache` lock,
   request conditions and artifact keys with this npm-identity probe; do not
   treat these four expected misses as the cause without evidence.
2. Continue project-wide maintenance across CLI/Inspector, CTS, compatibility
   APIs, HTTP, circu.js, extensions, and their owned tests. Keep validation
   focused and do not claim full-suite coverage.

## Handoff Update (2026-12-04, REPL Evaluation Cancellation)

REPL Ctrl-C cancellation is now implemented as a runtime-owned evaluation
scope rather than a CLI-only exit path. QuickJS owns scope cancellation and
continuation cleanup; libuv provides a signal-ingress hook that records the
request without re-entering JavaScript; circu.js exposes the evaluation API;
and the REPL restores its prompt after cancellation. CJS/ESM classification is
not involved.

### Commits And Validation

- QuickJS: `aa2912f` adds cancellable execution scopes and cancellation of
  associated promise, async-function, and async-generator continuations.
- libuv: `4c8095d9` adds the internal signal-ingress/delivery hook while
  preserving the public `uv_signal_t` layout.
- circu.js: `791eb37` adds the Evaluation API, SIGINT integration, and native
  lifecycle coverage. Root: `87dd260` wires the REPL; `b398bb6` adds the CLI
  regression.
- The native regression now also exercises a delayed targeted delivery while
  a later evaluation is active; it must not cancel the later evaluation.
- `ctest --test-dir circu.js/build -R '^evaluation_test$' --output-on-failure`
  passed 1/1 after rebuilding the native target. The staged CLI regression
  `tests/cts/cli-repl-sigint.test.ts` passed 1/1. No full suite was run.

### Boundaries

- Cancellation is limited to the active Evaluation scope. It does not cancel
  arbitrary external I/O or unrelated host callbacks.
- The staged CLI test may report an existing unsupported-lock-schema warning;
  that warning is unrelated to the cancellation assertion and the test still
  passed. A fresh root binary rebuild remains separate validation work.

## Handoff Update (2026-12-03, CTS v4 Unified Loader)

CTS v4 replaces the split CJS/ESM execution architecture with one strict
QuickJS module pipeline. CTS is an embeddable loader with a small standalone
run/eval entry; cno-cli retains project workflows, compatibility APIs, cache
installation, tasks and JSPACK construction. The implementation is committed
locally in dependency order. No full test suite or fresh build was run for this
handoff; review and validation scope stayed intentionally narrow.

### Commits

- QuickJS: `6c68294` adds staged module transactions, deferred loading and host
  bindings. Source review found and fixed an allocation-failure cleanup edge in
  the star-export bytecode reader before commit.
- circu.js: `99aaf56` exposes the module transaction/state APIs and bytecode
  ABI/debug flags to the runtime and TypeScript declarations.
- ext-oxc: `73f0cb6` adds compiler revision data to native transform cache keys.
- Sucrase: `9372695` reduces repeated delimiter scans in comment, regexp and
  template tokenization; review found no confirmed correctness issue.
- cno: `717735e` replaces the legacy Node module loader adapter with the
  unified CTS bridge.
- CTS: `e45b9e0` moves to version `4.0.0`, replaces CJS/ESM compilers with the
  unified runtime, moves host workflows out of CTS, and updates the Sucrase
  pointer; `02b9b56` adds its numeric module model, graph, transaction, loader
  extension and source-provider core.
- Root: `1de606d` commits the cno-cli composition, docs, maintainer guidance
  and nested gitlink updates; `e3ea0af` separately commits CTS integration-test
  migration.

### Review And Validation

- Bounded source review found no actionable root `--ext` entry-resolution
  regression and no actionable OXC API ownership issue. The earlier source-map
  warm-cache concern is handled by raw-debug artifact serialization.
- `git diff --check` passed in the edited owning repositories. This is a
  whitespace check only, not a build, type-check or runtime validation.
- No tests, builds or type-checks were run for this turn. Earlier checks in the
  ongoing implementation are not fresh evidence for this committed snapshot.
- Root `tests/cts/*` changes are v4 integration coverage. Concurrent Bun,
  Deno, Node and WebAPI test changes are unrelated and must remain uncommitted
  unless separately reviewed and explicitly grouped.

### Next Steps

1. Recheck the current root and nested repository status before any further
   work; the commits above are local and have not been pushed.
2. Preserve the remaining unrelated dirty Node test edits in
   `tests/node/fs-edge.test.ts`, `tests/node/fs-stream-options.test.ts`,
   `tests/node/http-net-edge.test.ts`, and `tests/node/worker-threads.test.ts`.
   Do not blanket-stage, reset, clean or push.
3. If the user requests validation, choose only a focused check justified by
   the changed contract; do not run the full suite by default. Existing staged
   binaries may not contain these native/CTS changes.
4. Root package version remains `1.1.0`; CTS package version is `4.0.0`. Do not
   bump the CLI version merely to mirror the loader's major version.

## Handoff Update (2026-12-02, Project-Wide Maintenance and TLS Closure)

This turn continued maintenance across all of `cno-cli`: CLI/Inspector, CTS, Web/Deno/Node/Bun, HTTP, circu.js/native, OXC/QUIC, tests, and documentation—not just the transformer. Work stayed local and was committed in independent owning-repository batches. A fresh native build and focused runtime tests passed; no full-suite result is claimed.

### Commits and Validation

- `cno`: `00bbd6a` closes the generic Duplex idle-timeout behavior of `TLSSocket.setTimeout()` against Node v24.22.3. Activity reuses the timer with `refresh()` to avoid repeated overflow warnings; overflow clamps to Node's `TIMEOUT_MAX` and warns only in the setter; a zero timeout validates and removes the same callback; and the public `.timeout` is updated before validation, matching Node.
- Root: `ea6a031` extends the focused TLS tests for one-shot/reconfigured timers, callback cancellation, invalid callbacks, timeout property state, overflow warning count, and destroy cleanup. `c38a193` synchronized the Sucrase/OXC test commits and their CTS/root gitlinks. Root `c93a3e0` separately synchronized the TLS `cno` commit as a gitlink update.
- Using `Node v24.22.3` as the oracle, after setup with isolated cache `/tmp/cno-maint-tls-20261202.Rs9oKr/cache`, `tests/node/tls-generic-timeout.test.ts` and `tests/node/tls.test.ts` passed (2/2 files). Root and cno `pnpm run type-check`, plus `git diff --check` in both repositories, passed.
- The focused test for Inspector commit `18943c1`, `tests/cts/inspector-main-transport.test.ts`, previously passed (1/1 file, 8/8 cases). It used the existing staged binary to load current TypeScript; this was not a fresh native build.
- This cleanup turn added cno commits `158b2b3` (WebSocket queue guard removal) and `e709cf2` (Fetch request-body union removal), HTTP commit `c99bd19` (native multi-chunk concatenation), root commit `19063e4` (BOM host-marker and symlink glob exclusions), Sucrase commit `348c54c`, OXC commit `45189e0`, CTS commit `b0def60`, and root gitlink commits `7bda615`, `e913ea7`, and `44084b7`.
- Fresh validation for those changes: `cmake --build build --target cno -j2` completed; `build/stage/cno setup --cache-dir=/tmp/cno-cleanup-verify-20261202` refreshed the test cache; nine focused files passed (Fetch, WebSocket, HTTP, H2, and CLI discovery, 9/9). Root and cno `pnpm run type-check` passed. Sucrase's two focused decorator parser files passed 47/47, OXC's `stage3_decorator_parser` tests passed 5/5, and HTTP `protocol-lifecycle.test.mjs` passed 8/8. No full-suite run was performed.
- Current maintenance state: root functional changes and the `cno`, `http`, `cts`, and `ext-oxc` gitlinks are committed. The Inspector audit found no further high-confidence net reduction: recent changes already removed routing/forwarding layers, while remaining transport, pause, and session ownership boundaries are behavioral contracts.

### Decorator and OXC/Sucrase Boundaries

- Sucrase parser tests are committed as `88bdd3a`; OXC parser tests as `37ac516`. The CTS Sucrase gitlink=`88bdd3a`, root CTS gitlink=`b83c651`, and OXC gitlink=`37ac516` are synchronized. The new syntax tests passed Sucrase 37/37 and OXC parser-boundary tests 4/4 (reported by the respective agents; this turn only rechecked commits and ownership).
- The boundary cases show parity for the parser samples tested, not complete parity across all syntax or Stage-3 runtime behavior. OXC parser/AST support and its legacy-decorator transformer option do not replace this project's Stage-3 lowering. `ext-oxc` currently maintains a SWC-derived pass, while Sucrase maintains independent parser/lowering/helpers.
- The `decorate` scan found no legacy `__decorate`/`__param`/`__metadata`/`Reflect.decorate` lowering or stub. Negative `__decorate` test assertions, valid Stage-3 helpers/transforms/runtime, and ordinary business names containing `decorate` are not legacy translation residue; do not remove them by keyword matching.
- Per the user's direction, syntax and lowering-semantic tests belong in Sucrase and `ext-oxc`; root `tests/cts` should cover CTS integration contracts such as backend selection, diagnostics/source maps, and CJS/ESM.

### Current State and Boundaries

- TLS implementation/test commits are `00bbd6a`/`ea6a031`; root `c93a3e0` synchronizes the cno gitlink to `00bbd6a`. Other repositories reviewed this turn (`cts`, Sucrase, `ext-oxc`, `circu.js`) are clean. Existing local branches have ahead/behind divergence; do not pull/rebase/push as part of this handoff.
- The latest root and cno `pnpm run type-check` passed. `build/stage/cno` was freshly rebuilt for the cleanup changes and the focused polyfill tests used an isolated cache refreshed from that binary. No full-suite run was performed.
- Preserve other maintainer/concurrent work: the independent `cno/src/node/process/mod.ts` change in the cno repository is committed as `2480fe5`; do not fold it into the TLS change.
- At this snapshot, the root branch is 185 commits ahead and 24 behind; cno is 127 commits ahead. Commits are local only; do not push. Do not reset, clean, or mix unrelated work.

### Next Maintenance Steps

1. Verify that root `c93a3e0` and cno `00bbd6a` remain aligned, then recheck all repository statuses and nested gitlinks before the next change.
2. Continue in dependency order from lower-level/native/extensions through Sucrase/OXC, cno/CTS, and finally root integration. Identify each owning repository and staged/unstaged ownership first; never blanket-stage parallel work.
3. Full UTS-46 parity for `domainToASCII`, REPL busy-loop SIGINT cancellation, and FFI closure lifetime remain broader items. Recheck current source, Node/host oracles, and architecture before changing them; do not claim closure with a narrow approximation.
4. Use `http://localhost:7897` if ordinary network access is unreliable. Keep lightweight work local; do not use Box. When pausing again, append a dated handoff at the top of this file and preserve prior history.

## Handoff Update (2026-12-02, Node Compatibility Closure)

This turn continued maintenance across the whole project, not only the transformer. The work was closed through code review, oracle comparison, focused tests, and owning-repository commits.

### Commits and Validation

- `cno`: `8b74c99` corrected the address-type error in `dns.lookupService()`; `4e39a43` aligned raw HTTP header validation and preserved state on failure; `b85bc60` aligned `SocketAddress` argument validation, field-read order, port/flowlabel ranges, and IPv6 normalization.
- Root: `8095db2`, `546de20`, and `021534c` added DNS, HTTP, and SocketAddress contract tests; `400bbae` updated the `cno` gitlink. The `SocketAddress` case covers the IPv4-compatible hexadecimal address `::c000:201`, whose canonical output is `::192.0.2.1`.
- After refreshing an isolated setup cache, `tests/node/net-socket-state.test.ts`, `tests/node/dns.test.ts`, and `tests/node/http-client-lifecycle.test.ts` passed (3/3); `pnpm --dir cno run type-check` and root `pnpm run type-check` passed; `git diff --check` passed in root and cno.
- The first SocketAddress run used a stale setup cache and failed; rerunning after refreshing the polyfills passed. Do not treat the stale-cache failure as a source regression, and do not omit the artifact-refresh step.

### Current State and Boundaries

- Root code/test HEAD was `400bbae`; the handoff document was committed separately afterward; cno HEAD was `b85bc60`. At closure, root and cno worktrees were clean. Other nested repositories were reviewed at their current state and were not included in these commits.
- Compatibility comparisons used Node v24.22.3. This turn ran only the specified Node tests and two TypeScript checks; no fresh native build or full-suite conclusion is established.
- The `decorate` scan found no legacy `__decorate`, `__param`, `__metadata`, or `Reflect.decorate` lowering/stub in production code. Negative assertions in OXC tests, Stage-3 helpers/diagnostics, and the Bun YAML business method named `decorate` are valid uses; do not remove them mechanically by keyword.

### Follow-up Maintenance

1. Continue maintaining root CLI/Inspector, CTS, Web/Deno/Node/Bun, HTTP, circu.js/native, OXC/QUIC, tests, and documentation. Confirm file ownership first; validate and commit independently, and never blanket-stage parallel work.
2. Continue checking edge semantics of Node surfaces such as SocketAddress, DNS, and HTTP against the current Node oracle. After polyfill changes, run focused tests with an isolated cache and perform the appropriate layer type-check/build.
3. Keep decorator parser/lowering syntax tests in Sucrase and `ext-oxc`; keep `tests/cts` for backend selection, diagnostics/source maps, CJS/ESM, and other integration tests. Semantic parity still requires TypeScript-oracle checks for evaluation order, receiver, and exceptions.
4. When pausing again, append a dated handoff at the top of this file and preserve the history. Do not reset, clean, overwrite, or mix another maintainer's work merely to obtain a clean status.

## Handoff Update (2026-12-02, Decorator Parser Alignment)

This turn continued maintaining the whole `cno-cli`, not only the transformer. Closure followed the Sucrase → CTS → OXC → root order. No native rebuild or full-suite run was performed.

### Commits and Validation

- Sucrase: `ee30328` fixed the parser branch that incorrectly rejected `@super.foo?.bar`; invalid `@super?.foo` remains rejected, with new class/member cases and TypeScript 5.9 oracle regressions.
- CTS: `162abe1` recorded the Sucrase `ee30328` revision. The earlier `324d3a5` runtime module-key inlining passed CTS type-check and 20 cases in `tests/cts/import-error-code.test.ts`.
- OXC: `adca788` added matching optional-super accept/reject boundary tests; no OXC production parser source fix was needed.
- Root: `7c8767b` updated the `cts` and `ext-oxc` gitlinks.
- Validation: Sucrase `test/parser-decorators.test.mjs` passed 37/37; OXC `stage3_decorator_parser_` passed 4/4 (`CARGO_BUILD_JOBS=1`, single-threaded); root and CTS `pnpm run type-check` passed; `git diff --check` passed in the relevant repositories.

### Current State and Boundaries

- Root and initialized nested worktrees were clean. The recorded heads were root `7c8767b`, CTS `162abe1`, Sucrase `ee30328`, and OXC `adca788`. The existing staged binary was not rebuilt for these parser/CTS changes; this does not establish a fresh native or full-suite result.
- The `decorate` scan found no legacy `__decorate`, `__param`, `__metadata`, or `Reflect.decorate` production lowering/stub. Stage-3 helpers, diagnostics, and test names are valid implementation coverage; do not delete them mechanically.
- Node v24.22.3 probing matched the current async-spawn ENOENT sequence (`error → close(errno, null)`) and `exitCode === errno`; the earlier null-state candidate was not committed. A Bun 1.4.4 executable runtime was unavailable locally. The existing `Subprocess.killed` fix and focused tests are covered, but there is no official runtime differential evidence.

### Follow-up Maintenance

1. Continue reviewing and committing in nested-repository dependency order. Refresh artifacts when touching CTS, Web/Deno/CLI, native code, or extensions; use `http://localhost:7897` when the network fails.
2. Keep decorator work in the respective Sucrase/OXC parser and lowering tests. Use the TypeScript oracle for evaluation order, receiver, and exception semantics; keep `tests/cts` focused on loader/backend integration.
3. Full `domainToASCII` UTS-46 parity, REPL busy-loop SIGINT cancellation, and raw FFI closure lifetime remain unresolved. Do not substitute a local approximation or an unsupported atomic change for root-cause design.
4. When pausing again, append a dated section at the top of this file and preserve the history. Never reset, clean, overwrite, or blanket-stage another maintainer's work.

## Handoff Update (2026-12-02, Inspector/Stream Closure)

This turn continued maintaining the whole `cno-cli`, not only the transformer. All changes were committed in batches by nested-repository and root ownership. No full fresh build or full-suite result is claimed.

### Commits and Validation

- `cno`: `ebd5c6a` made `Readable.from` async-iterator cleanup use one `open|closing|closed` state and a shared cleanup Promise, preventing duplicate `throw` calls from destroy/late `next()` rejections.
- Root: `6499426` added Stream regressions for listener leaks, pending `next()`, and late rejection; `b53b275` fixed Inspector CDP session-token invalidation, the single Debugger pending-resume owner, detach-cleanup event suppression, one native resume per epoch, and Target nested-command context propagation/gating.
- Focused Stream validation: after an isolated setup-cache refresh, `tests/node/stream-advanced.test.ts` passed (1/1 file, 31 cases). Focused CDP validation: `tests/node/cdp-protocol.test.ts` passed (1/1 file, 18 cases). Root `pnpm run type-check`, cno `pnpm run type-check`, and the relevant `git diff --check` commands passed.

### Parallel Dirty Work Preserved

- `cno/src/webapi/streams.ts`: pre-existing TextEncoderStream/TextDecoderStream inline-assignment refactor, not mixed into this Node Stream fix.
- `cts/src/task.ts`: pre-existing task-path simplification, retained for its own maintenance batch.
- Root `src/inspector/main/hooks.ts`: pre-existing Inspector-hooks simplification, retained for its own maintenance batch.
- The root `cts` gitlink showed `-dirty` because of the nested changes above; do not reset, clean, or blanket-stage them.

### Follow-up Boundaries

1. Continue reviewing and committing individually in dependency order: `circu.js`/extensions, Sucrase/OXC, `cno`/CTS, then root integration. Use the local proxy `http://localhost:7897` when the network fails.
2. Keep decorator syntax and lowering tests in `cts/deps/sucrase/test/` and `ext-oxc`. This turn's scan found no legacy `__decorate`/`__param`/`__metadata`/`Reflect.decorate` production translation or stub; do not remove valid Stage-3 helpers, diagnostics, or test names mechanically.
3. This turn established no native rebuild or full-suite result. For future native, CTS, Web/Deno/CLI, or extension changes, refresh the artifact layer required by the change and run the narrowest public-surface tests.

## Handoff Update (2026-12-02, Turn Closure)

This turn continued maintenance across all of `cno-cli`, including the transformer. Each repository's changes were reviewed by file ownership, validated with focused checks, and committed in separate batches. The narrow tests below do not establish repository-wide correctness.

### Commits This Turn

- Sucrase: `93a1ba2` fixes primitive receiver semantics for Stage-3 decorator `context.access.get`.
- CTS: `c90eb95` records the Sucrase gitlink; `92e2ac3` extracts a helper for exact cache reads shared by the synchronous and asynchronous resolvers.
- OXC: `9ea7de1` aligns the same getter receiver semantics; it removes the inappropriate object precheck from public `access.get`, retains validation for `set`/`has`, and expands runtime cases for primitive receivers.
- cno: `4d773d1` removes redundant Web Streams type assertions; `890abd5` shares Node util number formatting; `889bd47` shares DNS lookup/service error normalization; `3bb4de0` removes duplicate HTTP Server terminal-state forwarding.
- Root: `9253105` corrects a timing assumption in the TextDecoderStream upstream cancellation test; `9b2bd88` updates the cno/cts gitlinks; `fea8cf0` updates the ext-oxc gitlink.

### Validation Record

- The focused Sucrase decorator/parser suite passed 401/401; OXC `cargo test decorator_ -- --nocapture` passed 67/67, with an additional 4/4 Stage-3 parser boundary tests. OXC `context.access.get` semantics for primitive/object/null/undefined receivers now align with Sucrase; this does not establish complete parity for all decorator syntax and runtime details.
- Root `pnpm run type-check`, `pnpm --dir cno run type-check`, and `pnpm run type-check` in CTS passed.
- CTS `resolver-cache.test.ts` and `config-resolver.test.ts` passed, 2/2 files.
- After setup with an isolated fresh cache, all eight Node files passed: `tests/node/errno-errors.test.ts`, `dns.test.ts`, `http-net-edge.test.ts`, `http-onheaders-writehead-hook.test.ts`, `worker-messageport.test.ts`, `worker-threads.test.ts`, `util.test.ts`, and `inspect-parity.test.ts`. `streams-validation.test.ts` and `text-encoding-upstream.test.ts` also passed, 2/2.
- The manual reader-cancel assertion in `text-encoding-upstream.test.ts` waits for one event-loop task before checking upstream cancellation. `reader.cancel()` does not have to wait for the hidden `pipeTo` started by `pipeThrough` to finish cancelling the source. This corrects test timing without expanding the stream implementation's Promise/cancellation guarantees.
- `cmake --build build --target cno -j2` returned `ninja: no work to do`; it was not a fresh native rebuild. No repository-wide suite ran this turn, so native and cross-platform behavior received no new validation from that command.

### Repository Snapshot

- Root HEAD `fea8cf0`; `cno` `3bb4de0`; `cts` `92e2ac3`; `cts/deps/sucrase` `93a1ba2`; `ext-oxc` `9ea7de1`; `http` `4409c01`; `circu.js` `0b173ff`; QuickJS `ece8644`; `ext-quic` `d1ce8ec`. The root and all initialized nested repositories were clean at closure.
- Custom Stage-3 decorator lowering remains the production implementation in OXC/Sucrase. OXC parser support for the syntax does not mean the OXC transformer includes the required lowering. Scanning for legacy `__decorate`/`__param`/`__metadata`/`Reflect.decorate` translation residue found no production implementation requiring removal. Test references to `decorate`, diagnostic names, and Stage-3 helpers are valid content; do not delete them mechanically.
- Syntax and backend transformation-semantic tests continue to live in `cts/deps/sucrase/test/` and `ext-oxc`, respectively. `tests/cts` retains responsibility for loader integration tests covering backend selection, diagnostics, source maps, and CJS/ESM.

### Follow-Up Maintenance

1. Continue covering root CLI/Inspector, CTS, Web/Deno/Node/Bun, HTTP, circu.js/native, OXC/QUIC, tests, and documentation. Identify ownership of dirty files first, commit each repository/batch separately, and commit nested repositories before updating root gitlinks.
2. Continue aligning OXC/Sucrase Stage-3 parser and runtime semantics against the TypeScript oracle. Put boundary tests in the corresponding backend, and do not treat similar output as proof of matching evaluation order, receiver coercion, or exception behavior.
3. Superseded by the Dec 4 REPL Evaluation Cancellation handoff: scoped SIGINT cancellation is implemented. Keep platform ingress and continuation-isolation validation separate from the historical blocker.
4. Earlier maintenance records noted Node Unicode/UTS-46 differences in `domainToASCII`. Recheck the current code against the available Node version before assessing a complete mapper, dependencies, and setup/bundle boundaries. Do not substitute an isolated NFC/NFKC approximation for standard behavior.
5. At the next pause, prepend a dated handoff to this file and retain this section and the historical record. Do not reset, clean, or overwrite another maintainer's work merely to obtain a clean status.

## Handoff Update (2026-12-02)

This turn continued project-wide maintenance, including the transformer. This record covers validated commits made in separate batches; it does not claim a fresh repository-wide build or full-suite result.

### Commits and Validation

- `cno`: `1ec14dc` removes closure allocation from the successful assert-comparison path; `e62f160` prevents the shared failure helper from leaking into stacks; `0b316a2` simplifies process report collection. Later commits `0946a51`, `433fb68`, `faec106`, and `3fa5ebf` complete timer/crypto/stream/Request refactoring. Root `3b84d61` updates to the assert/process HEAD; the later cno gitlink update to `3fa5ebf` remained pending. Root `42465cc` strengthens assert stack tests to retain the named caller while hiding internal helpers. The cno type-check and 17 assert cases passed; after refreshing polyfills with setup, root `tests/node/assert.test.ts` passed 17/17 and all of `tests/node/process.test.ts` passed. Read-only review of the process changes found no behavior regression for ordinary inputs.
- `ext-oxc`: `4b176b9` adds cases accepting parenthesized computed-member decorator expressions and rejecting unparenthesized forms; root `9316bba` updates the gitlink. `cargo test stage3_decorator_parser_` passed 4/4.
- Sucrase parser grammar was unchanged; `cts/deps/sucrase/test/parser-decorators.test.mjs` passed 36/36.
- `http`: `4409c01` moves the shared H1/H2 buffered-body limit into the protocol module; root `2699760` updates the gitlink. Root H1/H2 body-cap tests passed across two files and 19 cases. The behavioral limit was unchanged.
- The `decorate` residue scan found no legacy `__decorate`/`__param`/`__metadata` or `Reflect.decorate` lowering/stub. Stage-3 implementations, names, helpers, and diagnostics remain valid; do not remove them through mechanical keyword matching. The new parser cases close only two expression boundaries and do not establish complete OXC/Sucrase syntax and runtime parity.

### State and Validation Boundaries

- Root HEAD was `acf1f65`, including Inspector network wiring, CLI stdin/result-pipe changes, and this handoff section; the root worktree was clean. Committed HEADs were `cno` `1f21424`, `ext-oxc` `4b176b9`, `http` `4409c01`, `cts` `65fca66`, and Sucrase `54c13f7`. The cno URL and CTS resolver changes from this turn were independently committed and their gitlinks synchronized.
- The root and all initialized nested repositories were clean; later batches had incorporated the uncommitted parallel changes. Direct TypeScript checks passed in root and cno. The `pnpm run type-check` wrapper had failed because the registry had no retrievable `@pnpm/linux-x64@12.18.0`; follow-up was needed to inspect local pnpm selection and registry configuration.
- Node assert/process and H1/H2 tests used the staged native binary from Dec 2 00:05 with refreshed setup/polyfills. This turn performed no native rebuild or repository-wide full suite. Direct TypeScript checks passed, but the pnpm wrapper did not. Process report default-filename/sequence boundaries and cross-platform execution still required follow-up validation.
- Historical Dec 2 observation, superseded by the Dec 4 REPL Evaluation Cancellation handoff: CPU busy loops originally could not be interrupted safely. The implemented fork-owned ingress and Evaluation scope replace that blocker without a competing `sigaction` chain or `sigwait`; external I/O cancellation remains a separate contract.

### Resumption Order

1. Continue reviewing each repository and batch separately. The worktrees were clean at this snapshot; if the next batch introduces dirty files, identify ownership before focused tests, type-checks, and an independent commit. Do not reset, clean, or blanket-stage.
2. The URL refactor removed the `pathApi` diagnostic, and direct TypeScript checks passed in root/cno. Restore validation through `pnpm run type-check` using a working local pnpm/registry configuration; use `http://localhost:7897` as needed if network access fails.
3. Continue decorator alignment in Sucrase and `ext-oxc` syntax/transformation tests. `tests/cts` should cover integration contracts such as backend selection, diagnostics/source maps, and CJS/ESM. Compare parser and runtime semantics against the TypeScript oracle; output shape does not replace validation of decorator evaluation order and exception semantics.
4. Maintenance covers root CLI/Inspector, CTS, Web/Deno/Node/Bun, HTTP, circu.js/native, OXC/QUIC, tests, and documentation. Commit nested repositories before updating root gitlinks; commit only independently verified batches.
5. At the next pause, prepend a dated handoff to this file and preserve the historical sections below.

## Claude Handoff Update (2026-12-01, Closure Verification)

Maintenance this turn still covered all of `cno-cli`, including more than the transformers. The following commits, artifacts, and validation boundaries can be checked; the focused tests in this section do not establish completion of the entire repository.

### Separate Commits

- Root `45c8951`: updated the `circu.js` gitlink to native commit `c1253eff` and added a real Web Worker termination regression with a busy `exit` listener.
- Root `3912a5f`: added TCP/pipe `net.Server.listen({ signal })` regressions for closure, relistening, pre-aborted signals, failed binds, and argument contracts.
- Root `ba0a2f9`: updated the `cno` gitlink to `db20f2a`; the subsequent maintenance commit `bb5c8ed` advanced that gitlink to `d63a362` alongside CLI completion cleanup. Note that `d63a362` also includes pre-existing fs/streams maintenance changes from the cno worktree; do not split or revert them during this turn.
- Root `bb5c8ed`: removed unused `context` state from REPL completion return values.
- `circu.js`: `c1253eff` `fix(worker): preserve termination through exit callbacks`, limited to six native files.
- `cno`: `db20f2a` `fix(net): release server listen abort listeners`; cno HEAD was `d63a362` at this handoff.

### Fresh Artifacts and Validation

- A single native build owner produced a fresh staged binary with `cmake --build build --target cno -j1` (2026-12-01 20:13, Debug/H2/QUIC/minify configuration). There were no concurrent native builds, and Box was not used.
- `build/stage/cno setup` successfully installed 218 Node, 66 Bun, and 24 shared files, plus `@cnojs/http`, into an isolated temporary cache.
- Worker: `tests/webapi/worker.test.ts --filter='terminate interrupts blocked worker execution'` passed 1/1; `tests/node/worker-exit-code-reporting.test.ts tests/node/worker-terminate-lifetime.test.ts` passed 2/2. Coverage included busy exit listeners, Atomics.wait, isolation across runtimes, exit codes, and natural teardown.
- Networking: `tests/node/network-resource-cleanup.test.ts` passed 10/10; `tests/node/net-lifecycle-edge.test.ts` passed 11/11; `pnpm --dir cno run type-check` passed. A Node/esbuild VM source harness also showed listener counts from HEAD to worktree changing from `[1,1,2,2,3,3]` to `[1,0,1,0,1,0]`, constructor signal listeners from 1 to 0, pre-abort emitting only `close`, failed-bind cleanup, and unchanged invalid-port behavior.
- CTS: after fresh setup in an isolated cache, `tests/cts/protocol-source-cache.test.ts`, `pack-layout-integrity.test.ts`, `pack-tamper-evidence.test.ts`, `pack-resolver.test.ts`, and `resolver-cache.test.ts` passed 5/5. The first run failed only because it reused a temporary cache already removed by another process; fresh setup resolved that failure.
- circu.js native: the separate `cmake --build circu.js/build --target worker_runtime_test teardown_runtime_test -j1` and corresponding CTest run passed 2/2. The native three-state test alone does not establish real cross-thread behavior; root tests also covered real parent/child Worker regressions.

### Items to Preserve and Hand Off

- The root's only remaining change was the `cts` gitlink showing `-dirty` because nested `deps/sucrase/yarn.lock` was dirty. The lockfile had approximately 640 additions/1083 deletions. Do not reset, clean, commit the whole change, or claim that Sucrase dependencies are settled on this basis.
- Pure decorator/parser grammar and lowering tests belong in `cts/deps/sucrase/test/` and `ext-oxc`. Both backends currently implement Stage-3 decorators; this does not establish full parity for legacy parameter decorators or every expression context. No legacy `decorate` translation residue was found; production `decorator/decorate` identifiers belong to the current implementation/diagnostics and must not be deleted mechanically.
- Root status retained only the `cts` gitlink because of the dirty Sucrase lockfile; `cno`, `circu.js`, and committed root files had no uncommitted changes from this turn. Do not reset, clean, overwrite, or mix commits merely to obtain a clean tree. `git diff --check` passed at this handoff.
- No full repository suite ran this turn. Complete Node/Bun oracle coverage, real Windows sockets, exceptions thrown by user event hooks, and native lock paths exercised across real threads remained validation boundaries. Continue committing in dependency order; use proxy `http://localhost:7897` if networking fails.

## Claude Handoff (2026-12-01)

This handoff covers all of `cno-cli`, including more than the OXC/Sucrase transformers. Continue maintaining the root CLI/Inspector (`src/`), CTS (`cts/`), Web/Deno/Node/Bun compatibility layer (`cno/`), protocol transport (`http/`), QuickJS/libuv native runtime (`circu.js/`), `ext-oxc/`, `ext-quic/`, tests, and documentation within their ownership boundaries. Pure Sucrase/OXC parser/transform tests belong in their respective backends; `tests/cts` should retain integration contracts such as loading, diagnostics, source maps, and CJS/ESM.

### Completed This Turn

- Root HEAD was `3fde1d2`, with CLI/Inspector, CTS, Web API, CJS, MessagePort, and worker termination regressions incorporated in separate batches. `b17e60b` updated the cno/cts gitlinks; the native gitlink remained to be synchronized when closing this section.
- `cno` was at `a36b8ac` (including `dc8d2ab` MessagePort, `b0c61a5` SHA-384 HMAC, and `dcac642` stream cancellation); `cts` was at `04b2a80` (including `5fb1503` Function coercion, `7c54b8f` npm aliases, and `04b2a80` store lookup); `http` was at `499c6ce`; `ext-oxc` was at `59cd05c`; `ext-quic` was at `d1ce8ec`.
- `circu.js` was at `44392a2`, and QuickJS at `ece8644`. Worker termination gained runtime interruption/wakeup and silent explicit termination; the root regression was `3fde1d2`.
- Recorded validation: OXC parser 16/16; Sucrase decorator/parser 42/42 (broader suite 400/400); HTTP lifecycle 7/7; linker 2/2; CJS interop 1/1; worker regression 1/1. The main build command returned a no-op; subsequently relinked `worker_runtime_test`/`teardown_runtime_test` passed 2/2 in both the main build and separate circu.js build. These results do not establish a fresh full-suite pass for the entire repository.
- The scan found no legacy `decorate` translation residue. Existing `decorator` text belongs to implementations, diagnostics, or valid backend tests; do not delete it mechanically.

### Worktree State to Preserve

- The root retained only this uncommitted file and a `cts` gitlink showing `-dirty` because of a dirty nested dependency. `cno`, `http`, `ext-oxc`, `ext-quic`, and `circu.js` were clean.
- `cts/deps/sucrase` had only a dirty `yarn.lock` (approximately 1842 changed lines). Differences from manifest/dependency declarations in `test/package.json`, including `esbuild@0.24.2` and `typescript-5.9-oracle`, still needed checking. Do not commit it alone, reset, or clean it; the Sucrase owner must reconcile it with the manifests and regenerate it.
- Do not use Box this turn. Keep a single native build owner and use at most `-j2`. Use `http://localhost:7897` if networking fails.

### Known Open Items

1. After committing this file, verify status, gitlinks, and the aggregate dirty state across the root and all nested repositories. CTS can be closed out only after ownership of the Sucrase lockfile is clear.
2. Run fresh builds, type checks, and focused runtime tests appropriate to the latest `cts`, `cno`, `http`, and native HEADs. There is no fresh full-suite evidence covering all latest source changes.
3. If parser parity work continues, preserve the boundary between OXC/Sucrase backend tests and CTS integration tests; do not change valid decorator implementation or diagnostic text.
4. As maintenance continues in other large modules, commit by functional boundary and keep unrelated dirty files out of each commit.

### Recommended Handoff Sequence

1. Read this section, `cts/AGENT.md`, and root `AGENTS.md`, then inspect each repository's `git status --short`, `git diff`, and gitlinks separately. Do not reset, clean, or overwrite another agent's dirty files.
2. Handle Sucrase/lower-level/native/http changes first, then `cno`/`cts`, and finally root gitlinks and integration tests. Validate and commit each batch independently.
3. For Node/Bun/utils edits, first run `setup` with the staged binary. CTS, Web/Deno/CLI/bootstrap changes generally require a rebuild; native/http/extension changes require the corresponding focused tests. Do not claim a complete pass from stale artifacts, no-op builds, or historical logs.
4. Before each commit, run `git diff --check`; afterward, verify the owning repository's HEAD, gitlinks, artifact timestamps, and aggregate dirty state. Retry network failures using proxy `7897`.
5. When pausing again, add a new dated section at the top of this file without overwriting history.

## Current State (2026-11-27)

This file records only closure work for the current worktree. Historical review notes are no longer evidence of current state.

### Committed and Validated

- Root OXC decorators/Bun bundle tests and lockfile: `6cf6d92`; `ext-oxc`: `471575f`.
- `circu.js` native teardown, asyncfs, streams, process, and related changes: `1b98fca`.
- `ext-quic` handshake/socket cleanup and class IDs across runtimes: `d1ce8ec`; the standalone runtime-class test passed.
- Root and CTS type checks, root CTest 15/15, and Deno QUIC integration tests passed.
- Bun CLI cache tests (with explicitly extended timeouts) and fs errno parity tests passed.

### Worktree State

- The current commit batch was closed out; the root and initialized nested repository worktrees were clean.
- OOM fixture headroom was not reproduced at 32/64 MB; that change was withdrawn and excluded from the commits.

### Commit and Validation Rules

1. Commit and validate nested repositories before updating root gitlinks.
2. Stage only the owning batch. Preserve unrelated dirty changes; do not reset, clean, or commit generated artifacts.
3. Keep a single native build owner and use at most `-j2`. Test results must correspond to current source and fresh artifacts.
4. Finally, check the root and all nested repository statuses and `git diff --check`, confirming that no untracked tests were omitted or unrelated files included.
