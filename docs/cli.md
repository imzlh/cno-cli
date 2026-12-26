# CLI

The CLI lives in `src/`. `src/cli.ts` owns the option registry, tokenization,
argument regions, and validation. `src/kernel.ts` prepares core settings and
owns runtime initialization. Commands consume prepared settings and their own
options. `src/config.ts` maps normalized values to CTS configuration. Bun mode
uses `src/bun-runtime.ts` to combine `src/bunfig.ts` and `src/bun-env.ts` settings;
other commands load environment files through `src/env.ts`.

## Entry Point

```text
src/main.ts
  registerExtensions()
  mainEntry()
  dispatch()
    parseArgv() / validateInvocation()
    loadBunRuntimeContext()  (Bun mode only)
    prepareKernel()
    command handler
```

Before dispatching, the CLI imports `../cno/src/main` so the runtime polyfills
are installed.

`dispatch()` applies the effective network settings:

- `--system-proxy`
- `--skip-cert-verify`

Process lifecycle handling is registered on the evbus runtime-event channel, so
the main process, test children, and workers share the same exit boundary.

## Command Routing

| Command | Owner | Notes |
| --- | --- | --- |
| `run <file>` | `src/commands/run.ts` | Creates CTS runtime and evaluates entry |
| `serve <file>` | `src/commands/serve.ts` | Loads the default server export and calls `Deno.serve()` |
| implicit `<file>` | `src/main.ts` -> `run.ts` | First non-command token becomes entry |
| `eval <code>` | `src/commands/eval.ts` | Evaluates source entry |
| `repl` | `src/commands/repl/` | Interactive evaluator |
| `test [paths]` | `src/commands/test.ts` | Runs test files in child processes |
| `task [name]` | `src/commands/task.ts` | Runs deno/package task definitions |
| `cache [file]` | `src/commands/cache.ts` | Resolves graph and writes lock |
| `pack <file>` | `src/commands/pack.ts` | Writes a self-contained `.jspack` module container |
| `setup` | `src/commands/setup.ts` | Installs raw Node, Bun, and shared TypeScript sources into cache |
| `exec <bin>` | `src/commands/bin.ts` | Resolves and spawns npm/package binaries |
| `bun [command]` | `src/main.ts` + `src/commands/bun-run.ts` | Runs files, scripts, tests, eval, the REPL, binaries or shell commands in Bun mode |
| `bun install`, `bun i`, `bun ci` | `src/commands/bun-install.ts` | Installs declared npm dependencies; `ci` replays the CTS lock |
| `bunx <package>` | `src/commands/bun-run.ts` | Alias for `bun x` |

`serve` evaluates the entry module, reads its default export, and starts
`Deno.serve()` with that export's `fetch` and optional `onListen` handlers. It
requires a non-null object default export with a function-valued `fetch`; an
optional `onListen` must also be a function. Other properties are ignored. It
does not run a file that calls `Deno.serve()` itself; use `run` for that shape.

## Bun Commands

`cno bun` uses cno's runtime and targets Bun 1.4.4 compatibility. It does not
require a Bun executable. `Bun.version` reports that target; `cno bun --version`
prints both the cno version and the target. Run `cno setup` first to install
the builtin sources.
Ordinary `cno run` can still import `bun` or `bun:sqlite` without reading
`bunfig.toml`, loading Bun environment files or adding the `bun` export condition.

Run `cno bun --help` for the command list, or put `--help` after a command
such as `cno bun test` to see its options. Help and version queries skip
project configuration, environment files and startup flags.

```sh
cno bun --port 8000 ./src/main.ts
cno bun run dev --watch
cno bun eval 'console.log(Bun.version)'
cno bun -p 'const value: number = 21; Promise.resolve(value * 2)'
cno bun repl
cno bun test -t '^math ' ./tests
cno bun x --no-install prettier --check src/
cno bunx -p typescript tsc --version
cno bun exec 'echo ready && bun ./src/main.ts'
```

- `cno bun run` lists scripts from the nearest `package.json`. Give it a name
  to run a script, including its `pre` and `post` scripts. Script names are
  literal, not globs. `--if-present` tolerates missing scripts, not failures.
- `cno bun entry.ts` prefers an existing source file; `cno bun run entry.ts`
  prefers a script with that name. Use `./entry.ts` to force the file or
  `cno bun run test` to run a script called `test`. Directory and extensionless
  targets select the concrete source before project configuration and preloads.
  For example, `cno bun ./view` can start `view.tsx`. With both `src.js` and
  `src/index.ts` present, `./src` picks the file and `./src/` picks the directory.
  Relative imports and `require` use different extension orders: given both
  `view.jsx` and `view.ts`, `import "./view"` picks JSX, while `require("./view")`
  picks TypeScript. Package lookup has its own order. Options after the target
  belong to the file or script, not to cno.
- `cno bun -e` and `cno bun -p` evaluate the code once as a module. `-p`
  also awaits and prints its completion value (42 in the example). Code
  containing only declarations prints `undefined`. cno tracks completion
  through a source transform, not Bun's engine; for complex control flow,
  use an explicit final expression or `-e` with `console.log`.
- Use `--` after the source to pass an argument starting with `-`. Inline
  code, extensionless source files and `cno bun run -` (standard input)
  default to TSX. `cno bun repl`
  starts the cno REPL with Bun preloads, defines and JSX.
- A Bun entry that exports `default { fetch(request) { … } }` automatically
  starts `Bun.serve` with that object. This also works for stdin, eval and
  worker entries. `-p` prints the listener address instead of a completion
  value. Imports, preloads, test files, routes-only objects and objects with a
  `stop` method do not start an implicit server. Call `Bun.serve` explicitly
  when you need the server handle or a routes-only configuration.
- `cno bun x` and `cno bunx` run binaries from local packages, the system
  search path or cno's npm cache. `-p` means `--package` here. Use
  `--no-install` to prevent downloads. For packages with dependencies, cno
  reuses a tree under `<cacheDir>/bunx/<package>@<version>` without editing
  the current project's manifest, `node_modules` or `cts.lock`. Arguments
  after the binary name, including `--`, belong to the binary.
- `cno bun exec` runs a quoted shell command. Ordinary `cno exec` takes a
  package binary name instead.

`--bun` has two distinct uses:

- On `cno run`, `eval`, `repl`, `test`, `cache` and `pack` it selects Bun mode.
  Place it before Bun-specific options. For instance, `cno cache --bun app.ts`
  prepares the graph for `cno bun run --frozen app.ts`; `cno pack --bun app.ts`
  builds a `.jspack`, not a Bun bundle. Both commands use cno's formats.
- Inside `cno bun run` or `cno bun x`, `--bun`/`-b` forces Bun mode for Node
  commands and Node-shebang binaries. A Bun shebang already selects it.
  `cno run --bun tool` alone does not force a Node-shebang tool into Bun mode.

### Automatic Installation

For bare imports such as `import "hono"`, Bun mode chooses between local
`node_modules` and the shared CTS npm store. This does not create a project
tree. Use `--install=<mode>` or `auto` under `[install]` in `bunfig.toml`:

| Mode | Package lookup |
| --- | --- |
| `auto` (default) | Use the store only if the local search finds no `node_modules` directory |
| `fallback` | Try local packages first, then the store for missing packages |
| `force` | Bypass local packages and use the store |
| `disable` | Require local packages; do not fall back to the store |

From highest to lowest priority: `--no-install` (`disable`), `-i` (`fallback`),
`--install=<mode>`, then `[install].auto`. In TOML, `false` means `disable` and
`true` means `fallback`. `cno bun test` disables automatic installation;
run `cno bun install` first if tests import packages by name.

The same lookup policy applies when scanning with `cache --bun` or `pack --bun`.
Explicit `npm:` requests can use the store in any mode; `force` also bypasses
local packages for those requests. Selecting `disable` or `--no-install` blocks
downloads. Use `--cached-only` to block downloads without changing how bare
imports search local packages and the store.

### Installing Declared Dependencies

`cno bun install` (alias `cno bun i`) installs npm dependencies declared in
the nearest `package.json` into that project's `node_modules`. It records
direct and transitive package versions in `cts.lock`. It does not run lifecycle
scripts, edit the manifest, or read or write `bun.lock` or `bun.lockb`.
Both `install` and `x` accept `--ignore-scripts` and `--yes`/`-y` for
compatibility; installation already skips scripts and does not prompt.
Passing new package names or using `workspace:` or local `file:` dependencies
is unsupported.

Each project owns its dependency links. Two projects can share the CTS cache
without changing which version a package uses in the other project.
Root binaries use symlinks on Unix and `.cmd` shims on Windows. Reinstallation
removes obsolete managed entries but preserves unrelated files and user replacements.
If linking is interrupted, fix the reported error and repeat the install with
the same options. Until it succeeds, Bun mode refuses to reuse the old module
graph against a partially updated tree.

- `--npm-mode=soft` (default) gives packages that declare dependencies their
  own directories in the project. Links to packages without declared
  dependencies point directly to the cache.
- `--npm-mode=hard` creates project-local directories for every package under
  `node_modules/.cts`. Files are hard-linked from the cache when possible,
  otherwise copied. This isolates dependency links, not file contents:
  editing a hard-linked file in place can change the cached file too.

| Option | Effect | `[install]` default |
| --- | --- | --- |
| `--dry-run` | List requested dependencies without resolving them or changing the tree or lock | `dryRun` |
| `--production`, `-p` | Exclude development-only packages and never write the lock | `production` |
| `--omit=<group>` | Exclude `dev`, `peer` or `optional` from the installed tree (repeatable) | `dev`, `peer`, `optional` |
| `--offline` | Only use packages already cached | `offline` |
| `--frozen-lockfile` | Replay exact install versions from `cts.lock` without updating it | `frozenLockfile` |
| `--no-save` | Install packages without writing `cts.lock` | `lockfile.save = false` |
| `--lockfile-only` | Write `cts.lock` from cached manifests or registry metadata without changing `node_modules` | — |

By default cno installs root development dependencies, required peers and
optional dependencies. It skips unavailable or incompatible optional packages
and does not install peers marked optional in `peerDependenciesMeta` solely
because they are peers. Set `dev`, `peer` or `optional` to `false` under
`[install]` to omit a group.

`--omit` filters the tree, not the lock. A fresh install resolves metadata
for all groups but fetches registry archives only for the selected packages.
`--production` freezes an existing install snapshot. Without one it resolves
the graph but does not save a lock. Use `--omit=dev` to write a full lock
while installing only production dependencies.

For duplicate names, optional dependencies override regular dependencies,
which override peers. Omitting optional packages does not restore a shadowed
regular dependency. Root development declarations win during a full install.
A cold production install uses the regular declaration for a shared name;
replaying an existing lock retains the pinned version.

Run `cno bun install` or `cno bun install --lockfile-only` to record the
install graph. Registry packages need no tarball download in lockfile-only
mode; direct tarball dependencies still need their manifests. The default
project lock can move with `package.json`; an external `--lock-dir` keys
projects by absolute path. `cno bun ci` is shorthand for
`cno bun install --frozen-lockfile`.
It checks all root declarations before filtering, including aliases, ranges,
groups and optional-peer markers. Reordering declarations or changing scripts
does not invalidate the snapshot. Projects with declared dependencies require
install records, not just a module graph from `cno cache`. An empty project needs
no lock. Frozen installs may download pinned archives; use `cno bun ci --offline -p`
for a production install without network requests.

For `install` and `x` (including their aliases), `--registry=<url>` overrides
the default registry. Otherwise the first available setting wins:
`BUN_CONFIG_REGISTRY`, `NPM_CONFIG_REGISTRY`, `npm_config_registry`, project
`[install].registry`, user `[install].registry`, then `.npmrc`. Only files
loaded for the command participate. `[install.scopes]` overrides the registry
for matching scopes. Project settings override user settings per scope.
Specify public HTTP(S) URLs without credentials, queries or fragments.
These commands do not use npm authentication tokens. For example:

```toml
[install]
registry = "https://registry.npmjs.org"

[install.scopes]
"@example" = "https://packages.example.org"

[install.lockfile]
save = false
```

`save = false` under `[install.lockfile]` is equivalent to `--no-save`.
Omit it when preparing a lock for `cno bun ci`.

### bunfig.toml

Explicit `cno bun run` and implicit entry execution use the same CLI-over-bunfig
precedence, even where Bun 1.4.4 handles them differently.
Bun mode looks for `bunfig.toml` in the effective working directory (`--cwd`),
not the entry's parent directory or its ancestors. `bun install` also reads
`$XDG_CONFIG_HOME/.bunfig.toml` (or `$HOME/.bunfig.toml` if `XDG_CONFIG_HOME`
is unset); project `[install]` keys override user defaults. `bun x` and `bunx`
look for the user file only. `--config`/`-c` selects a single TOML file instead
of discovery. `--no-config` skips bunfig loading. Relative config paths,
`./` preloads and test roots use the effective working directory, even when
the selected config lives elsewhere.

Module resolution ignores `deno.json` and `deno.jsonc`. Each local importer uses
its nearest `tsconfig.json` or `jsconfig.json` for `paths` and `baseUrl`, preferring
`tsconfig.json` in the same directory. JSX settings come from the config in
the effective working directory, not a nested importer's directory.
`--tsconfig-override=custom.json` selects one file for both aliases and JSX
throughout the graph.

The Bun reader accepts JSONC (including trailing commas) and follows local
`extends` paths such as `"../configs/base.json"` relative to each declaring
file. Use the exact filename: cno does not add `.json`, resolve package names
or merge arrays of base configs. JSX settings inherit individually; a child's
`paths` table replaces the parent's. Relative alias targets use the effective
`baseUrl` or, without one, the directory that declared `paths`. Bare imports
also try `baseUrl` before package lookup.

```toml
preload = ["./bootstrap.ts"]

[define]
FEATURE = "true"
"process.env.CHANNEL" = "'preview'"

[loader]
".asset" = "file"
".note" = "text"
".settings" = "toml"

[run]
shell = "bun"
silent = true

[test]
root = "./tests"
preload = ["./tests/setup.ts"]
timeout = 5000
retry = 1
pathIgnorePatterns = ["**/fixtures/**"]
```

- Tests use `[test].preload` instead of the top-level `preload`. Both accept
  a string or a list. Repeatable `--preload`/`-r` modules follow the configured
  list. In the Bun command region `--require` and `--import` also add preloads.
  Use these flags on the program itself, not on a parent package script.
- `[define]` maps identifiers or dotted names to strings containing
  JSON, quoted strings or `undefined`. These substitutions do not create global
  variables or set environment values.
- `[loader]` maps quoted extensions to `js`, `jsx`, `ts`, `tsx`, `json`, `text`,
  `file`, `wasm` or `toml`. The built-in defaults include JSX for `.js` and TOML for
  `.toml`. TOML modules export the document by default and top-level fields by
  name; dates and times are strings.
- The `file` loader exports the asset's `import.meta.filename` by default:
  an absolute path for a local file or a virtual `pack:/` identity in a
  [pack](#pack-command). To read the contents, use an explicit import
  attribute such as `with { type: "bytes" }` or `with { type: "text" }`.
- `--define`/`-d` and `--loader`/`-l` each **replace their entire bunfig table**.
  Repeat the option for each mapping you need. For example, `-d FEATURE:false`
  drops the configured `process.env.CHANNEL` substitution but keeps `[loader]`.
  `-l .note:text -l .settings:json` replaces `[loader]` and keeps `[define]`.
- `jsx` (`react`, `react-jsx` or `react-jsxDEV`), `jsxFactory`, `jsxFragment` and
  `jsxImportSource` configure JSX. `--jsx-runtime=classic` or `automatic`,
  `--jsx-factory`, `--jsx-fragment` and `--jsx-import-source` override bunfig
  values. Explicit JSX settings in the selected tsconfig take precedence.
- `[run]` sets package script defaults: `silent` suppresses command echoes,
  `shell` selects `bun` or `system`, and `bun` requests Bun mode for Node
  commands. Within `cno bun run`, the corresponding flags are `--silent`,
  `--shell` and `--bun`.
- `[install].auto` controls [automatic installation](#automatic-installation).
  Use `offline = true` to restrict explicit installs too. Package scripts and
  `cno bun exec` pass download restrictions to nested `bun` and `bunx` commands
  run by cno.
- `[serve].port` and `--port` supply defaults for `Bun.serve`. An explicit
  `port` in code takes priority, followed by `BUN_PORT`, `PORT`, `NODE_PORT`,
  the CLI flag, a nonzero bunfig port and finally 3000. The default is fixed
  before preloads run. `--port=0` requests an ephemeral port.
  `--console-depth` overrides `[console].depth` for console inspection.

### Environment Files

Bun mode reads `BUN_OPTIONS` from the process environment instead of
`NODE_OPTIONS`. It accepts startup options, not a command, entry, `--`,
or eval/print code (`-e` or `-p`). Options for the selected command precede
explicit command flags. A later scalar value wins; repeated preloads run in
order. For example, `BUN_OPTIONS='--console-depth=2' cno bun --console-depth=4 app.ts`
uses depth 4. A `BUN_OPTIONS` value loaded from `.env` is visible to the
program but does not supply startup arguments for that invocation.

Existing process variables take priority. From highest to lowest priority,
Bun mode reads `.env.<mode>.local`, `.env.local`, `.env.<mode>` and `.env`.
`BUN_ENV` takes precedence over `NODE_ENV`. The default is development for
programs; `bun install` uses production unless development is selected. The
`x` and `bunx` commands only read explicit `--env-file` paths when selecting
a registry. Test mode uses `.env.test.local`, `.env.test` and `.env`, skipping
`.env.local`. `cno bun test` selects these files even with another mode in the
environment, setting `NODE_ENV=test` only if unset.

Repeatable `--env-file` paths replace automatic discovery, with later files
winning. Resolve relative paths from the effective working directory. Setting
`env = false`, setting `file = false` under `[env]` or passing `--no-env-file`
disables automatic discovery without suppressing explicitly supplied files.
Package scripts and binary launchers inherit explicit files but do not load
automatic files themselves. A nested `bun` program reads its own working
directory’s files, so `cd sub && bun app.ts` can use `sub/.env`. In contrast,
`cno bun exec` loads the environment before running its shell command.

### Bun Tests

`cno bun test` discovers JavaScript and TypeScript files with `.test`, `_test`,
`.spec` or `_spec` suffixes, including extensions mapped to a source loader.
Recursive discovery skips dot directories and `node_modules`. `[test].root`
sets the default search directory. Repeatable `--path-ignore-patterns` globs
replace `[test].pathIgnorePatterns` and match paths relative to the working
directory. Bare arguments filter paths by substring. If any argument starts
with `./` or `../` or is absolute, cno treats all file arguments as explicit
paths relative to the working directory, not `[test].root`. For example,
`cno bun test ./checks/plain.ts` runs a source file without a test suffix.
Ignore patterns still apply. Unlike `cno test`, `cno bun test` treats
arguments after `--` as literal file paths or filters, not test module arguments.

Import test helpers from `bun:test`. In local modules without a runtime import
of `bun:test`, the Bun test loader supplies lexical bindings for `test`, `it`,
`describe`, their `x` variants, `beforeEach`, `afterEach`, `beforeAll`, `afterAll`,
`expect`, `expectTypeOf`, `jest` and `vi`. These are not properties of `globalThis`.
Use `--globals=false` to disable the implicit bindings. Always import `mock`
and `spyOn` explicitly. Ordinary `cno test` supports explicit `bun:test`
imports but does not add implicit names or apply `[test]` settings.

- `--test-name-pattern`/`-t` applies a regular expression to the full test name.
  `--pass-with-no-tests` allows empty selections. A missing search root or a
  single missing explicit path still fails. With multiple explicit paths,
  cno skips missing paths and applies the empty-selection rule to the result.
- `--only` selects focused tests; `--todo` runs tests marked todo.
  `--only-failures` hides passing and skipped results, not user output.
- `--timeout` sets the default timeout for a test or hook (5000 ms), separate
  from the per-file watchdog (`CNO_TEST_CHILD_TIMEOUT_MS`, default 60000 ms).
  `--retry` retries failed attempts, including per-case hooks, but not unmet
  assertion counts or unexpectedly passing `todo`/`failing` cases. Do not
  combine retries with per-case `repeats`. `--rerun-each` repeats a whole
  file in fresh children; zero and one both run once.
- Each file runs in its own process, so `--isolate` is already the default.
  Files run serially unless parallelism is requested, e.g. `--parallel=2`.
  `--bail` stops after the first failure; `--bail=2` stops after two. Bailing
  forces serial execution. Tests within a file run serially.
- `--randomize` shuffles files and entries within suites. `--seed=<n>`
  enables shuffling with a repeatable seed. The corresponding `[test]` keys
  are `randomize` and `seed`; pair a configured seed with `randomize = true`.
  Other defaults include `timeout`, `retry`, `rerunEach`, `only` and `onlyFailures`.

## Argument Parsing

`src/cli.ts` makes the first non-flag token decide the command:

```text
cno run app.ts a b   -> cmd=run, positional=[app.ts, a, b]
cno app.ts a b       -> cmd=null, implicit run
cno task build       -> cmd=task
cno -e "code"        -> cmd=eval
```

Arguments have three separate regions:

```text
cno [prefix options] <command> [command options] <entry> [script args]
cno --conditions=dev run --cache-dir=.cache app.ts --inspect -- user-value
    └ prefix ─────┘     └ command ───────┘        └ script args ────────┘
```

The registry defines each option's value syntax, aliases, and owner. The parser
preserves every occurrence and its original tokens, so repeated values and
missing values are validated before a later option can hide them.

Outside Bun mode, core options (`--inspect*`, `--require`, `--import`, `--loader`,
`--conditions`, `--memory-limit`, `--max-stack-size`, `--max-old-space-size` and `--v8-flags`)
take effect only in the prefix. In the command region they are recognized and
retained in the raw command arguments, but remain inactive. For example,
`cno --require=./init.cjs run app.ts` loads the preload;
`cno run --require=./init.cjs app.ts` does not. Unknown options and missing
required values are rejected in both option regions.

Runtime options such as `--cache-dir` can establish prefix defaults. A value in
the owning command's region overrides that default. Command-specific options
such as `test --filter` remain scoped to their commands. `--cwd` is accepted
in the `run`, `task` and Bun command regions, before the entry or task name; it is
not a prefix option.

Outside Bun mode, `run`, `serve`, `eval`, `task`, `exec` and implicit run stop
option parsing at their entry, source text, task name or binary name. Every
subsequent token, including `--`, empty strings and apparent cno options, is
forwarded unchanged.

In Bun mode, `--` ends option parsing but does not prevent subcommand selection:
`cno bun -- run --help` and `cno bun run -- --help` both select the script named
`--help`. Explicit and implicit run consume a single `--` immediately after the
target. With `bun -e` or `bun -p`, options after the source are still parsed
until `--` or the first positional argument. A single `--` immediately after
that first argument is also consumed. In contrast, `bun x` and `bunx` forward
every argument after the binary name, including `--`.

`test`, `cache` and `pack` accept options among their targets until `--`.
Ordinary `cno test` forwards the remaining arguments to test modules; in Bun
mode they are literal file paths or filters instead.

### Run Working Directory

`cno run --cwd <dir> <file>` executes with `<dir>` as the process working
directory. A relative `<dir>` is resolved from the invocation directory.
Relative file entries are resolved from the new directory; absolute entries
keep their identity. `Deno.cwd()`, `process.cwd()`, relative filesystem I/O,
preloads, and command-region runtime paths use the new directory. Project
configuration is still discovered from the resolved entry's directory, and
relative imports and `require()` remain relative to their importing module.
The directory remains in effect for timers and other work after entry evaluation.
A missing directory or a non-directory fails before the entry runs.

`run <name>` still falls back to a matching task when the target is not a
file. File detection uses the requested working directory, including for
extensionless files. Task discovery and execution honor `--cwd`; an explicit
task `--config` path and the default `INIT_CWD` retain their invocation-directory
base. `run` without a target lists tasks using these same task rules.

Outside Bun mode, environment files and prefix `--import-map` files are read
before dispatch, so relative paths retain the invocation-directory base. For example,
`cno run --env-file=.env --cwd=app main.ts` reads `.env` from the invocation
directory and executes `app/main.ts` with `app` as its working directory.
Tokens after the entry, including `--cwd`, are script arguments.

## Core Preparation

Outside Bun mode, `prepareKernel()` loads prefix env files followed by command
env files in occurrence order, then validates `NODE_OPTIONS`. Bun mode instead
parses `BUN_OPTIONS` before loading [environment files](#environment-files)
and preparing the kernel.

`NODE_OPTIONS` uses the same registry and option tokenizer as the CLI. Its
string grammar recognizes whitespace, double quotes, and escapes within double
quotes; it does not expand shell syntax. Only core options and `--no-warnings`
are allowed. Command options, positional tokens, malformed quoting, and missing
values fail explicitly. In `NODE_OPTIONS`, `-r` means `--require`; in the Bun
command region it means `--preload` and elsewhere on the CLI it means `--reload`.

Node options establish core defaults, with explicit prefix values taking
precedence. Repeated conditions and Node preloads accumulate in that order.
The cno-specific `--memory-limit` / `CTS_MEMORY_LIMIT` retains priority over
the compatibility `--max-old-space-size` limit.

Commands that execute code use `openKernelRuntime()`: attach the Inspector,
create CTS, initialize argv and polyfills, run configured Bun preloads if any,
then `--preload` modules in prefix / command order, followed by Node preloads
from `NODE_OPTIONS` (outside Bun mode) and the prefix.
A Node-style `--loader` in the prefix emits an unsupported-loader warning;
the Bun command option with the same name selects an extension loader.

Configuration retains its owning layer: project settings provide defaults,
prepared core settings override them, and effective command runtime options
apply last. Commands do not rescan argv or `NODE_OPTIONS` to recover core values.

## Runtime Lifetime And Exit

Entry evaluation can finish while timers, servers, or dynamic imports are still
active. `run` and `eval` call the kernel session's `finish()` at that boundary.
It lets the Inspector stop keeping the process alive; it leaves the runtime and
Inspector bridge usable by pending application work. An Inspector opened later
through the bridge also receives this exit policy.

`KernelRuntime.close()` is terminal and idempotent. Concurrent calls share one
promise; it disposes the bridge, detaches the Inspector, and cleans up CTS even
if detachment fails. Construction or initialization failures use the same close
path while preserving the original error. The REPL closes its session when it
ends. Bounded commands such as `cache` and `pack` release their CTS runtime in
`finally` after success or failure.

`src/main.ts` synchronizes the exit status with `os.setExitCode()` after dispatch
and on native `EV.BEFORE_EXIT`, after user `beforeExit` handlers. Explicit
`process.exitCode` takes precedence over the first nonzero status requested by
runtime diagnostics. Synchronizing the status neither stops pending work nor
adds polling handles; `beforeExit` can schedule more work and run again.

Terminal process cleanup runs once on native `EV.EXIT`, after user exit/unload
handlers. It stops CLI network services, closes remaining lock stores, and
releases process-owned resources. Returning from the command handler does not
trigger this cleanup.

## Worker Configuration

Runtime initialization publishes a schema-filtered configuration snapshot through
`src/config.ts`. Arrays and nested maps, including conditions, import maps,
scopes, and path aliases, are copied; changing the runtime configuration does not
mutate the published snapshot. Empty maps are preserved so worker-directory
settings cannot replace an explicitly empty parent mapping. The schema also
carries resource limits, JSX settings, request/cache timing, runtime feature
switches and Bun settings such as defines and loader mappings.

Web and Node workers receive this snapshot and decode another independent copy.
They prepare an empty core invocation with `inheritNodeOptions: false`, so parent
Inspector options and Node preloads are not executed again. Both file and eval
workers receive the decoded configuration. Test children instead reconstruct
their separately transmitted argument regions and prepare their own invocation.

## Runtime argv

The parser builds an `Args` object used by `cno/src/utils/args.ts`. `src/main.ts`
sets this for every command so `Deno.args`, `process.argv`, and related values
are not limited to `run`.

`kernelArgs`, `commandArgs`, and `scriptArgs` share storage with the legacy
`internalArgs`, `actionArgs`, and `args` names. `process.execArgv` contains the
original prefix tokens, plus the eval spelling and source for eval invocations;
it excludes command options and `NODE_OPTIONS`. Script arguments feed both
`Deno.args` and `process.argv` without being reparsed.

## Common Flags

| Flag | Effect |
| --- | --- |
| `--cache-dir=<dir>` | Override CTS cache directory |
| `--lock-dir=<dir>` | Override lock directory |
| `--no-lock` | Use in-memory lock only |
| `--frozen` | Refuse resolution not already in lock |
| `--reload`, `-r` | Precache before running (`-r` means `--preload` in Bun mode) |
| `--precache` | Precache before running |
| `--no-http` | Disable http/https remote imports |
| `--no-jsr` | Disable JSR imports |
| `--no-node` | Disable Node builtin resolution |
| `--no-oxc` | Disable OXC extension use |
| `--disable-cache` | Disable module cache behavior |
| `--ignore-scripts` | Skip deferred npm lifecycle scripts during cache |
| `--npm-mode` | Select `normal`, `soft` or `hard` for `cno cache`; [Bun installs](#installing-declared-dependencies) default to `soft` |
| `--silent`, `-q` | Reduce output |

The CLI accepts many Deno permission and unstable flags as no-ops so Deno-style
commands can run without immediate flag failures.

## Runtime Flags

These options apply to the runtime commands (`run`, `serve`, `eval`, `test`,
`cache`, `pack`, `repl`); `--env`/`--env-file` also applies to `task`:

| Flag | Effect |
| --- | --- |
| `--ext=<lang>` | Language for an extensionless entry or `-` |
| `--env`, `--env-file=<path>` | Load an env file before the entry (repeatable) |
| `--preload=<module>` | Evaluate a module before the entry (repeatable) |
| `--location=<url>` | Value for `globalThis.location` |
| `--import-map=<file>` | Import map for bare specifiers; relative targets resolve from the map's directory and the CLI map replaces import maps from config files |
| `--request-timeout=<ms>` | Download timeout for http/jsr/npm fetches (default 120000) |
| `--jsr-cache-ttl=<days>` | JSR module metadata time-to-live (default 7) |
| `--jsx-pragma=<name>` | JSX element factory (default `React.createElement`) |
| `--jsx-fragment-pragma=<name>` | JSX fragment factory (default `React.Fragment`) |
| `--enable-inline-sourcemap` | Honor `//# sourceMappingURL` annotations shipped with passthrough js/mjs/cjs sources: the referenced map (resolved relative to the source file) is loaded into the native runtime so stack traces point at the original source. Transpiled sources need no flag — their maps are injected once at transpile time and survive `.jsc` caching. Off by default because each annotated file costs one stat, read, and JSON parse. Scheme-qualified annotations (`data:`, `https://`) are skipped, as are packed (`.jspack`) modules — pack strips annotations — and annotated modules stay out of the bytecode cache so every load re-injects. |

`--import-map` was previously an accepted no-op; it now loads the file and
fails when the file cannot be read.

## Serve Command

`cno serve` runs the entry's `default.fetch` export through `Deno.serve`.
`--port` (default 8000) and `--host` (default 0.0.0.0) select the TCP address.

- `--cert=<file>` together with `--key=<file>` enables TLS; both are PEM files
  and must be supplied as a pair. The listen line reports `https` when TLS is
  active.
- `--unix=<path>` listens on a Unix socket instead of TCP; `--port`/`--host`
  are ignored in that mode. Unix sockets cannot be combined with the TLS pair.

TLS options belong after `serve`; a `--cert` placed before the command stays
the accepted cross-command no-op.

## Inspector Flags

Inspector addresses are validated in `src/inspector/options.ts`.
`src/kernel.ts` owns attachment, the runtime bridge, and cleanup for commands
that execute code. Place Inspector options before the command:

```sh
cno --inspect[=host:port] run app.ts
cno --inspect-brk[=host:port] eval "code"
cno --inspect-wait[=host:port] test tests/
```

The inspector must attach before `createRuntime()` so it can wrap module hooks
before CTS installs its own engine hook.

## Cache Command

`cno cache` without an entry collects specifiers from:

- `deno.json` or `deno.jsonc` imports
- `package.json` dependencies
- `package.json` devDependencies
- `package.json` optionalDependencies

`cno cache --bun` skips Deno imports. The nearest `package.json` above the
resolved local entry determines package dependencies, npm configuration and
the default project lock location. Without an entry, discovery starts in the
effective working directory. Without a package, the lock defaults to the
shared cache. Bunfig and command-line preloads still resolve from the working
directory and are scanned without being executed.

Before an install, Bun-mode caching also prepares declared dependencies,
including aliases, development tools and required peers. A declaration does
not require a package to export its root. Unavailable or incompatible optional
packages are skipped, but a real import must still resolve. With
`--npm-mode=soft` or `hard`, cno creates project links before scanning the entry
and its preloads. An existing `cno bun install` tree takes precedence: caching
scans that tree without relinking it or restoring omitted groups. Without an
entry it scans the installed roots and reports missing packages. Caching does
not create install records for `cno bun ci`. With `--frozen`, Bun-mode caching
validates the current tree without changing its links or rewriting the lock,
even if `--npm-mode` requests a different layout.

For `--frozen` replay, use the same runtime mode, export conditions and automatic
installation policy as when caching. After changing the installed versions,
dependency groups, store location or link mode, run `cno cache --bun <entry>`
again before frozen execution. Adding `--conditions=bun` to an ordinary cno
command does not select Bun mode or make its lock edges interchangeable.

`cno cache <file>...` resolves every entry. If any entry belongs to the local
project, it also seeds package dependencies, including development tools; the
entry graph supplies the relevant import-map edges. A local entry's nearest
project config is used even when the command is launched from another directory,
matching `cno run` and `deno cache`. Multiple local entries may share one project
config root; entries from different project roots must be cached in separate
invocations because one resolver cannot apply multiple import maps. Remote-only
entries do not seed unrelated project dependencies.

The command sets `persistLock: true`, so it is the normal path that writes
`cts.lock`. Both invocation forms share runtime preparation and cleanup, including
failures during entry resolution or dependency scanning.

## Pack Command

`cno pack <entry> [-o output.jspack]` resolves one complete module graph and
writes it to a portable container. The entry project's nearest config is used
even from a parent directory. With `--bun`, package and config discovery follow
the same rules as `cache --bun`. Output defaults
to `<entry-name>.jspack` in the current directory. `--silent`/`-q` suppresses
both progress and the final artifact summary; `cno pack --help` lists the
pack-specific options.

An extensionless entry uses TypeScript by default (TSX with `--bun`), matching `cno run`.
Use `--ext=js`, `--ext=jsx`, or another explicit language when needed.

For a Bun project, package with `--bun` and start the resulting container
with ordinary `cno run`:

```sh
cno pack --bun ./app.ts -o app.jspack
cno run ./app.jspack
```

The pack captures the resolved graph, including the results of loader mappings,
define substitutions and JSX runtime dependencies. Bun packs restore build-time
export conditions unless conditions are supplied at launch. A mismatched set
fails closed; the automatic installation mode need not be repeated.
The pack replays the bunfig and
CLI preloads captured at pack time, in order before the entry. Explicit
`--preload` options at launch run first, before the captured list. A local
`bunfig.toml` does not add another round of preloads. You do not need the
original `bunfig.toml`. Environment files are not packaged automatically;
provide runtime variables separately. A `file` loader result such as
`pack:/logo%201.asset` identifies a packed module, not a file on disk.
Import the asset as `bytes` or `text` at pack time if the program needs its contents.

Packed execution never resolves missing edges against the original source tree.
A dependency or compile error therefore fails the pack instead of producing a
partially portable artifact. Source bytes are retained beside bytecode so a pack
can recompile when the QuickJS bytecode ABI differs or import attributes require
the source path. Dependency downloads may populate the shared CTS cache, but
packing does not create or update `cts.lock`. Use `cno cache` for graph locks or
`cno bun install` for declared package dependencies. Packs retain references to
Bun builtins, not the implementations. Run `cno setup` on the destination host.

## Setup Command

`cno setup` installs raw TypeScript sources for Node builtins, Bun builtins, and
shared utilities to:

```text
<cacheDir>/node
<cacheDir>/bun
<cacheDir>/utils
```

It prefers local checkout sources such as `cno/src/node`, `cno/src/bun`, and
`cno/src/utils`, searching upward from the current directory and then from the
executable. The executable search keeps a staged development binary attached to
its checkout when it is invoked from another project. If no local source is
found, setup can fetch these files from GitHub. Setup does not precompile Bun
sources; CTS transforms and caches raw TypeScript as it is loaded.

The bare `bun` specifier and `bun:index` resolve to `<cacheDir>/bun/index.ts`.
For `bun:x`, CTS first checks `<cacheDir>/bun/x.ts`, then
`<cacheDir>/bun/x/index.ts`. Supported names are resolved as builtins before
import maps, npm, or network lookup; other `bun:*` names are reserved and may
fail as unknown builtins.

After editing only the staged polyfill sources, running setup is usually enough
to refresh the runtime cache.

## Test Command

For Bun mode, see [Bun Tests](#bun-tests). Ordinary `cno test` discovers files matching:

```text
[._]test.[jt]sx?
```

Skipped directories:

```text
node_modules, .git, dist, build, build_release
```

Recursive discovery also skips a test whose first 1 KiB contains a standalone
host marker:

```ts
// @cno-host: false
```

An explicitly supplied file path bypasses both the discovery pattern and this
marker, so a host-specific file can still be run deliberately for diagnostics.

Use repeatable `--exclude=<path-or-glob>` options to remove files or directories
from the discovered set. `--ignore` is accepted as a Deno-compatible spelling
and also accepts comma-separated values.
Relative patterns are resolved from the current working directory; `*` and `?`
match within one path segment and `**` spans path segments. Quote globs so the
shell does not expand them first:

```sh
cno test --exclude=tests/fixtures --ignore='**/slow*.test.ts' tests
```

Exclusions also apply to explicitly supplied files. If they remove every test,
the command still fails unless `--permit-no-files` is present.

Scheduling and budget flags:

- `--timeout=<ms>` overrides the per-file worker timeout (default 60000).
  `CNO_TEST_CHILD_TIMEOUT_MS` remains the environment fallback; the flag wins.
- `--concurrency=<n>` runs test files in parallel (default 4). `--jobs`, `-j`,
  and `--parallel` are Deno-compatible spellings of the same knob; when mixed,
  the precedence is `--concurrency` > `--jobs` > `--parallel`, and a bare
  `--parallel` uses the default width.
- `--shuffle[=<seed>]` randomizes the order test files run in, which surfaces
  order-dependent suites. The effective seed is printed to stderr, so a failing
  order can be replayed with `--shuffle=<seed>`.
- `--no-run` discovers and counts matching files without executing them. Deno
  type-checks under this flag; cno has no type checker, so it only proves
  discovery. An empty set still fails unless `--permit-no-files` is present.

Each test file runs in a real child process using a versioned environment
sentinel carrying the prefix and command arguments separately. This
keeps process and signal behavior closer to normal runtime behavior than a
worker-only runner. Test script arguments are passed directly in the child
argv; they cannot become runner flags. `exec` and `task` also preserve prefix
tokens when forwarding to a cno child and do not promote inactive command
options into that child's prefix.
