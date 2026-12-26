import { BUN_COMPAT_VERSION } from '../cno/src/utils/versions';
import type { BunSubcommand } from './cli';
import { compilerRevision, version } from './version';

const os = import.meta.use('os');
const console = import.meta.use('console');

// Colour decision must follow the stream we write to (stdout), not stdin —
// `cno --help > file` used to embed ANSI escapes.
const isTTY = os.guessHandle(os.STDOUT_FILENO) == 'tty';

const C = {
    bold:  (s: string) => isTTY ? `\x1b[1m${s}\x1b[0m`  : s,
    cyan:  (s: string) => isTTY ? `\x1b[36m${s}\x1b[0m` : s,
    dim:   (s: string) => isTTY ? `\x1b[2m${s}\x1b[0m`  : s,
    green: (s: string) => isTTY ? `\x1b[32m${s}\x1b[0m` : s,
    warn:  (s: string) => isTTY ? `\x1b[33m${s}\x1b[0m` : s,
    red:   (s: string) => isTTY ? `\x1b[31m${s}\x1b[0m` : s,
};

export { C, isTTY };

export function showVersion(bun = false): void {
    console.log(`cno ${version}${compilerRevision ? ` (CTS ${compilerRevision.slice(0, 12)})` : ''}`);
    if (bun) console.log(`Bun compatibility target: ${BUN_COMPAT_VERSION}`);
}

function bunCommands(): string {
    return `${C.bold('BUN COMMANDS')}
  ${C.cyan('cno bun [run]')} <target> [args…] Run a file, package.json script or binary; ${C.cyan('cno bun run')} lists scripts
  ${C.cyan('cno bun eval')} <code>            Evaluate inline code as a module (also ${C.cyan('cno bun -e')})
  ${C.cyan('cno bun -p')} <code>              Evaluate once, await the completion value and print it
  ${C.cyan('cno bun repl')}                   Start the cno REPL with Bun settings and preloads
  ${C.cyan('cno bun test')} [paths…]          Discover .test, _test, .spec and _spec files; use ${C.cyan('./')} for explicit paths
  ${C.cyan('cno bun install')}                Install declared npm dependencies (alias: ${C.cyan('cno bun i')})
  ${C.cyan('cno bun ci')}                     Install with ${C.cyan('--frozen-lockfile')} using ${C.cyan('cts.lock')}
  ${C.cyan('cno bun x')} <package> [args…]    Run a binary; ${C.cyan('--package')}/${C.cyan('-p')} selects its package
  ${C.cyan('cno bun exec')} <script>          Execute a shell command string, not a package name
  ${C.cyan('cno cache --bun')} [file]         Cache the Bun dependency graph, including preloads
  ${C.cyan('cno pack --bun')} <file>          Capture Bun transforms and preloads in a ${C.cyan('.jspack')}; launch with ${C.cyan('cno run')}
  ${C.dim('Run cno bun <command> --help for command-specific flags.')}`;
}

export function showBunHelp(command?: Exclude<BunSubcommand, 'pack'>): void {
    const usage = {
        run: 'cno bun run [options] [file|script|binary] [args…]',
        eval: 'cno bun eval [options] <code> [args…]',
        repl: 'cno bun repl [options]',
        test: 'cno bun test [options] [paths or filters…]',
        x: 'cno bun x [options] <package[@version]> [args…]',
        exec: 'cno bun exec [options] <script>',
        install: 'cno bun install [options]',
        cache: 'cno cache --bun [options] [files…]',
    };
    const sections = [
        `${C.bold('cno')} v${version} — Bun compatibility target ${BUN_COMPAT_VERSION}`,
        `${C.bold('USAGE')}\n  ${C.cyan(command ? usage[command] : 'cno bun [command] [options] [target] [args…]')}`,
    ];
    if (!command) sections.push(bunCommands());
    sections.push(`${C.bold('BUN OPTIONS')}
  ${C.cyan('--cwd')}=${C.dim('<path>')}                   Select the working directory before bunfig and .env discovery
  ${C.cyan('--config')}, ${C.cyan('-c')} ${C.dim('<file.toml>')}       Use this file instead of discovering ${C.cyan('bunfig.toml')}
  ${C.cyan('--no-config')}                    Skip bunfig loading
  ${C.cyan('--env-file')}=${C.dim('<path>')}              Replace automatic .env discovery (repeatable; later files win)
  ${C.cyan('--no-env-file')}                  Disable automatic .env loading (explicit ${C.cyan('--env-file')} still applies)
  ${C.cyan('--cache-dir')}=${C.dim('<path>')}             Override the CTS cache directory
  ${C.cyan('--cached-only')}                  Refuse dependency downloads`);
    if (command === 'install' || command === 'x') {
        sections.push(`${C.bold('REGISTRY')}
  ${C.cyan('--registry')}=${C.dim('<url>')}               Select the default registry for ${C.cyan('bun install')} and ${C.cyan('bun x')}
  ${C.dim('Use a public HTTP(S) registry without credentials.')}`);
    }
    if (command === 'install') {
        sections.push(`${C.bold('BUN INSTALL OPTIONS')}
  ${C.cyan('--production')}, ${C.cyan('-p')}               Skip dev-only packages; replay existing pins without writing ${C.cyan('cts.lock')}
  ${C.cyan('--omit')}=${C.dim('<dev|peer|optional>')}     Filter the installed tree, not lock resolution (repeatable)
  ${C.cyan('--offline')}                      Install only from the CTS cache
  ${C.cyan('--frozen-lockfile')}              Check all root declarations and replay ${C.cyan('cts.lock')} without updating it
  ${C.cyan('--no-save')}                      Install without writing ${C.cyan('cts.lock')}
  ${C.cyan('--lockfile-only')}                Resolve registry metadata into ${C.cyan('cts.lock')} without changing node_modules
  ${C.cyan('--dry-run')}                      List requested dependencies without installing
  ${C.cyan('--npm-mode')}=${C.dim('<soft|hard>')}         Link leaf packages to the cache (soft, default) or keep all packages local (hard)
  ${C.dim('cno bun i is an alias. cno bun ci implies --frozen-lockfile.')}
  ${C.dim('Reads package.json without editing it, running lifecycle scripts or using Bun lockfiles.')}`);
    } else if (command === 'x') {
        sections.push(`${C.bold('BUNX OPTIONS')}
  ${C.cyan('--package')}, ${C.cyan('-p')} ${C.dim('<package>')}         Select the package providing the requested binary
  ${C.cyan('--no-install')}                   Use only installed binaries or cached packages
  ${C.cyan('--bun')}, ${C.cyan('-b')}                      Force Bun mode for Node commands and Node-shebang binaries
  ${C.dim('cno bunx is an alias. All arguments after the binary name are forwarded unchanged.')}`);
    } else if (command === 'exec') {
        sections.push(`${C.bold('BUN EXEC OPTIONS')}
  ${C.cyan('--shell')}=${C.dim('<bun|system>')}           Choose the shell for the command string
  ${C.cyan('--bun')}, ${C.cyan('-b')}                      Force Bun mode for Node commands and Node-shebang binaries
  ${C.dim('Pass the command as a single quoted string, e.g. cno bun exec "echo ready && bun app.ts".')}`);
    } else {
        if (command !== 'test') {
            sections.push(`${C.bold('PACKAGE LOOKUP')}
  ${C.cyan('--install')}=${C.dim('<mode>')}               Bare imports: auto (default), fallback, force or disable
  ${C.cyan('-i')}                             Try local packages, then the CTS store (fallback)
  ${C.cyan('--no-install')}                   Disable automatic installation`);
        }
        sections.push(`${C.bold('RUNTIME OPTIONS')}
  ${C.cyan('--preload')}, ${C.cyan('-r')} ${C.dim('<module>')}         Append to configured preloads (repeatable; aliases: ${C.cyan('--require')}, ${C.cyan('--import')})
  ${C.cyan('--define')}, ${C.cyan('-d')} ${C.dim('<name:value>')}      Replace all [define] constants (repeatable)
  ${C.cyan('--loader')}, ${C.cyan('-l')} ${C.dim('<.ext:loader>')}     Replace all [loader] mappings (repeatable, e.g. ${C.cyan('.txt:text')}, ${C.cyan('.png:file')})
  ${C.cyan('--tsconfig-override')}=${C.dim('<path>')}     Select a tsconfig for path aliases and JSX
  ${C.cyan('--jsx-runtime')}=${C.dim('<mode>')}           Choose classic or automatic JSX
  ${C.cyan('--jsx-import-source')}=${C.dim('<package>')}  Set the automatic JSX runtime package
  ${C.cyan('--jsx-factory')}, ${C.cyan('--jsx-fragment')}  Override classic JSX factories`);
        if (command !== 'cache') {
            sections.push(`${C.bold('OUTPUT AND SERVER')}
  ${C.cyan('--port')}=${C.dim('<n>')}                     Default port for ${C.cyan('Bun.serve')}
  ${C.cyan('--console-depth')}=${C.dim('<n>')}            Object inspection depth for console output`);
        }
    }
    if (command === 'run') {
        sections.push(`${C.bold('BUN RUN OPTIONS')}
  ${C.cyan('--silent')}                       Suppress package script command echoes
  ${C.cyan('--shell')}=${C.dim('<bun|system>')}           Choose the package script shell
  ${C.cyan('--bun')}, ${C.cyan('-b')}                      Force Bun mode for Node commands and Node-shebang binaries
  ${C.cyan('--if-present')}                   Succeed if the requested script is missing
  ${C.dim('Without a target, list package.json scripts. Use ./ to force a file or - for stdin.')}`);
    } else if (command === 'test') {
        sections.push(`${C.bold('BUN TEST OPTIONS')}
  ${C.cyan('--globals=false')}                Disable implicit test bindings; import helpers from ${C.cyan('bun:test')}
  ${C.cyan('-t')}, ${C.cyan('--test-name-pattern')} ${C.dim('<expr>')} Match full test names by regex, including suite names
  ${C.cyan('--path-ignore-patterns')}=${C.dim('<glob>')}  Replace configured ignore patterns (repeatable)
  ${C.cyan('--timeout')}=${C.dim('<ms>')}                 Timeout per test or hook ${C.dim('(default: 5000)')}
  ${C.cyan('--retry')}=${C.dim('<n>')}                    Retry failed tests
  ${C.cyan('--rerun-each')}=${C.dim('<n>')}               Repeat each test file in fresh processes
  ${C.cyan('--randomize')}, ${C.cyan('--seed')}=${C.dim('<n>')}        Shuffle files and entries within suites; use a seed for replay
  ${C.cyan('--parallel')}${C.dim('[=<n>]')}               Run test files in parallel (otherwise serial)
  ${C.cyan('--isolate')}                      Use a fresh process per file (already the default)
  ${C.cyan('--bail')}${C.dim('[=<n>]')}                   Stop after n failures (default: 1; forces serial execution)
  ${C.cyan('--only')}, ${C.cyan('--todo')}                 Select focused tests or run tests marked todo
  ${C.cyan('--only-failures')}                Hide passing and skipped results
  ${C.cyan('--pass-with-no-tests')}           Allow empty selections, not a missing root or single explicit path
  ${C.dim('Use ./ for explicit files. Arguments after -- are literal paths or filters.')}
  ${C.dim('Automatic installation is disabled. Install declared packages with cno bun install.')}`);
    } else if (command === 'eval') {
        sections.push(`${C.bold('BUN EVAL OPTIONS')}
  ${C.cyan('cno bun -e')} ${C.dim('<code>')}              Evaluate once as a module
  ${C.cyan('cno bun -p')} <code>              Evaluate once, await the completion value and print it`);
    }
    sections.push(C.dim('BUN_OPTIONS sets startup defaults. Run cno setup to install the Bun builtins.'));
    console.log(sections.join('\n\n'));
}

export function showHelp(): void {
    console.log(`
${C.bold('cno')} v${version} — Deno-compatible TypeScript runtime on circu.js

${C.bold('USAGE')}
  ${C.cyan('cno')} [core options] [command] [options] [entry] [args…]

${C.bold('COMMANDS')}
  ${C.cyan('run')}    ${C.cyan('<file|task>')} [args…]     Run a TypeScript/JavaScript file or package script
  ${C.cyan('serve')}  ${C.cyan('<file>')} [args…]           Serve the entrypoint's default.fetch export
  ${C.cyan('task')}   [name] [args…]          Run a task from ${C.cyan('deno.json')} or ${C.cyan('package.json')}
  ${C.cyan('exec')}   ${C.cyan('<command>')} [args…]       Run an npm package binary, same as pnpx
  ${C.cyan('eval')}   ${C.cyan('<code>')}                  Evaluate inline code
  ${C.cyan('cache')}  ${C.cyan('<file>')}                  Pre-download deps and write lock
  ${C.cyan('pack')}   ${C.cyan('<file>')} [-o ${C.dim('<out.jspack>')}]     Pack an entry and its deps into a portable ${C.cyan('.jspack')} container
  ${C.cyan('repl')}                           Start an interactive TypeScript REPL
  ${C.cyan('setup')}                          Install raw Node/Bun/shared TypeScript sources from the checkout or pinned revision
  ${C.cyan('test')}   [paths…]                Run test files matching ${C.cyan('[._]test.[jt]sx?')}
  ${C.cyan('bun')}    [command] [args…]       Run files, package scripts and tests using ${C.cyan('bunfig.toml')}
  ${C.cyan('bunx')}   ${C.cyan('<package>')} [args…]       Run a package binary (alias for ${C.cyan('cno bun x')})

  ${C.dim(`If the first argument is a file path, ${C.cyan('cno run')} is implied.`)}

${C.bold('COMMON OPTIONS')}
  ${C.cyan('--cache-dir')}=${C.dim('<path>')}             Cache directory ${C.dim('(default: ~/.cts)')}
  ${C.cyan('--lock-dir')}=${C.dim('<path>')}              Override the ${C.cyan('cts.lock')} directory
  ${C.cyan('--no-lock')}                      Disable lock file
  ${C.cyan('--frozen')}                       Fail if any import is missing from lock
  ${C.cyan('--reload')}, ${C.cyan('-r')}                   Pre-cache without invalidation ${C.dim('(-r means --preload in Bun mode)')}
  ${C.cyan('--precache')}                     Pre-cache the entry's dependency graph first
  ${C.cyan('--disable-cache')}                Disable compiled-bytecode caching ${C.dim('(fetched sources are still cached)')}
  ${C.cyan('--cached-only')}                  Refuse network downloads
  ${C.cyan('--no-http')}                      Disable http/https imports
  ${C.cyan('--no-jsr')}                       Disable jsr: imports
  ${C.cyan('--no-node')}                      Disable Node.js compatibility
  ${C.cyan('--no-oxc')}                       Disable OXC native acceleration
  ${C.cyan('--silent')}, ${C.cyan('-q')}                   Suppress download progress
  ${C.cyan('--polyfill')}=${C.dim('<path>')}              Custom polyfill bundle
  ${C.cyan('--npm-mode')}=${C.dim('<normal|soft|hard>')}  Materialize node_modules on ${C.cyan('cno cache')} ${C.dim('(soft: top-level links, hard: full tree, default: normal)')}
  ${C.cyan('--ignore-scripts')}               Skip npm lifecycle scripts on ${C.cyan('cno cache')}
  ${C.cyan('--bun')}                          Select Bun mode for run, eval, repl, test, cache or pack

${C.bold('CORE OPTIONS (before the command)')}
  ${C.cyan('--memory-limit')}=${C.dim('<size>')}          e.g. ${C.cyan('256MB')}, ${C.cyan('1GB')}
  ${C.cyan('--max-stack-size')}=${C.dim('<size>')}        e.g. ${C.cyan('4MB')}
  ${C.cyan('--max-old-space-size')}=${C.dim('<MB>')}      Node-compatible memory limit
  ${C.cyan('--v8-flags')}=${C.dim('<flags>')}             Supports --max-old-space-size
  ${C.cyan('--require')}, ${C.cyan('--import')}=${C.dim('<module>')}   Node-style preload ${C.dim('(repeatable; NODE_OPTIONS outside Bun mode)')}
  ${C.cyan('--loader')}=${C.dim('<module>')}              Accepted with a warning; loader hooks are not implemented
  ${C.cyan('--conditions')}=${C.dim('<list>')}, ${C.cyan('-C')} ${C.dim('<list>')}  Extra package.json export conditions
  ${C.dim(`Example: ${C.cyan('cno --require=./init.cjs run app.ts')}`)}

${C.bold('RUN OPTIONS')}
  ${C.cyan('--cwd')}=${C.dim('<path>')}                   Working directory for the file or task ${C.dim('(before the entry)')}
  ${C.cyan('--ext')}=${C.dim('<lang>')}                   Language for an extensionless entry or ${C.cyan('-')} ${C.dim('(default: ts; Bun: tsx)')}
  ${C.cyan('--env')}, ${C.cyan('--env-file')}=${C.dim('<path>')}       Load an env file before the entry ${C.dim('(repeatable)')}
  ${C.cyan('--preload')}=${C.dim('<module>')}             Evaluate a module before the entry ${C.dim('(repeatable)')}
  ${C.cyan('--location')}=${C.dim('<url>')}               Value for ${C.cyan('globalThis.location')}
  ${C.cyan('--import-map')}=${C.dim('<file>')}            Import map for bare specifiers ${C.dim('(replaces config-file maps)')}
  ${C.cyan('--request-timeout')}=${C.dim('<ms>')}         Download timeout for http/jsr/npm fetches ${C.dim('(default: 120000)')}
  ${C.cyan('--jsr-cache-ttl')}=${C.dim('<days>')}         JSR module metadata time-to-live ${C.dim('(default: 7)')}
  ${C.cyan('--jsx-pragma')}=${C.dim('<name>')}, ${C.cyan('--jsx-fragment-pragma')}=${C.dim('<name>')}  JSX factories ${C.dim('(default: React.createElement / React.Fragment)')}
  ${C.cyan('--enable-inline-sourcemap')}      Honor ${C.dim('//# sourceMappingURL')} maps shipped with js/mjs/cjs sources
  ${C.dim(`Shared by the runtime commands; ${C.cyan('--env')}/${C.cyan('--env-file')} also applies to ${C.cyan('task')}.`)}
  ${C.dim(`Use ${C.cyan('-')} as the entry to read the program from stdin.`)}

${C.bold('SERVE OPTIONS')}
  ${C.cyan('--port')}=${C.dim('<n>')}                  Listening port ${C.dim('(default: 8000)')}
  ${C.cyan('--host')}=${C.dim('<hostname>')}           Listening hostname ${C.dim('(default: 0.0.0.0)')}
  ${C.cyan('--cert')}=${C.dim('<file>')}, ${C.cyan('--key')}=${C.dim('<file>')}    TLS PEM certificate and key ${C.dim('(enables https; both required)')}
  ${C.cyan('--unix')}=${C.dim('<path>')}               Listen on a Unix socket instead of TCP

${C.bold('EVAL OPTIONS')}
  ${C.cyan('--eval')}, ${C.cyan('-e')} ${C.dim('<code>')}              Evaluate inline code
  ${C.cyan('--print')}, ${C.cyan('-p')} ${C.dim('<expr>')}             Evaluate and print the result

${bunCommands()}

${C.bold('TEST OPTIONS')}
  ${C.cyan('--filter')}=${C.dim('<substr>')}              Only run tests whose name matches
  ${C.cyan('--exclude')}=${C.dim('<path|glob>')}          Skip matching files or directories ${C.dim('(repeatable)')}
  ${C.cyan('--ignore')}=${C.dim('<path|glob,...>')}       Deno-compatible alias for ${C.cyan('--exclude')}
  ${C.cyan('--timeout')}=${C.dim('<ms>')}                 Per-file worker timeout ${C.dim('(default: 60000; env: CNO_TEST_CHILD_TIMEOUT_MS)')}
  ${C.cyan('--concurrency')}=${C.dim('<n>')}              Test files in parallel ${C.dim('(default: 4)')}
  ${C.cyan('--jobs')}, ${C.cyan('-j')}=${C.dim('<n>')}, ${C.cyan('--parallel')}${C.dim('[=<n>]')}    Deno-compatible spellings of ${C.cyan('--concurrency')}
  ${C.cyan('--shuffle')}${C.dim('[=<seed>]')}             Shuffle test file order; prints the seed for replay
  ${C.cyan('--no-run')}                       Discover and count test files without running them
  ${C.cyan('--fail-fast')}                    Stop at the first failure ${C.dim('(forces serial)')}
  ${C.cyan('--permit-no-files')}              Exit 0 when no test file matches
  ${C.dim(`Everything after ${C.cyan('--')} reaches the test files as ${C.cyan('Deno.args')}.`)}

${C.bold('TASK OPTIONS')}
  ${C.cyan('--cwd')}=${C.dim('<path>')}                   Task lookup and execution directory ${C.dim('(also supported by run)')}
  ${C.cyan('--config')}=${C.dim('<path>')}                Task configuration file

${C.bold('PACK OPTIONS')}
  ${C.cyan('--out')}, ${C.cyan('-o')} ${C.dim('<file.jspack>')}        Container output path ${C.dim('(see')} ${C.cyan('cno pack --help')}${C.dim(')')}

${C.bold('SETUP OPTIONS')}
  ${C.cyan('--polyfill-revision')}=${C.dim('<commit>')}   Fetch imzlh/cno at a full 40-character Git SHA (overrides local source)

${C.bold('DENO COMPATIBILITY')}
  ${C.cyan('--allow-*')}, ${C.cyan('--deny-*')}, ${C.cyan('-A')}        Accepted and ignored — cno grants everything
  ${C.cyan('--unstable-*')}, ${C.cyan('--check')}, ${C.cyan('--doc')}, ${C.cyan('--trace-ops')}   Accepted and ignored

${C.bold('NETWORK')}
  ${C.cyan('--system-proxy')}                 Use a configured proxy for fetch, WebSocket and EventSource
  ${C.dim('                                 Env vars win over the Windows registry, per scheme:')}
  ${C.dim(`                                 ${C.cyan('HTTP_PROXY')}, ${C.cyan('HTTPS_PROXY')}, ${C.cyan('ALL_PROXY')}, ${C.cyan('NO_PROXY')} (lowercase too)`)}
  ${C.cyan('--skip-cert-verify')}             Disable TLS certificate verification

${C.bold('DEBUGGER OPTIONS (before the command)')}
  ${C.cyan('--inspect')}${C.dim('[=host:port]')}          Start CDP inspector (default port: 9229)
  ${C.cyan('--inspect-brk')}${C.dim('[=host:port]')}      Start CDP inspector and break on first line
  ${C.cyan('--inspect-wait')}${C.dim('[=host:port]')}     Start CDP inspector and wait for DevTools to connect

${C.bold('META')}
  ${C.cyan('--version')}, ${C.cyan('-v')}                  Print version
  ${C.cyan('--help')}, ${C.cyan('-h')}                     Print this message

${C.bold('ENVIRONMENT')}
  ${C.cyan('CTS_EXT_PATH')}                   Directory of native extensions (default: <cno-dir>/ext)
  ${C.cyan('CTS_CACHE_DIR')}                  Override cache directory
  ${C.cyan('CTS_LOCK_DIR')}                   Override the ${C.cyan('cts.lock')} directory
  ${C.cyan('CTS_SILENT')}                     Suppress output ${C.dim('(true/false)')}
  ${C.cyan('CTS_DISABLE_CACHE')}              Disable module caching ${C.dim('(true/false)')}
  ${C.cyan('CTS_ENABLE_HTTP')}/${C.cyan('_JSR')}/${C.cyan('_NODE')}      Toggle each protocol ${C.dim('(true/false)')}
  ${C.cyan('CTS_NO_OXC')}                     Disable OXC acceleration ${C.dim('(true/false)')}
  ${C.cyan('CTS_ENABLE_INLINE_SOURCEMAP')}    Honor embedded sourceMappingURL maps ${C.dim('(true/false)')}
  ${C.cyan('CTS_MEMORY_LIMIT')}               e.g. ${C.cyan('1GB')}
  ${C.cyan('CTS_MAX_STACK_SIZE')}             e.g. ${C.cyan('4MB')}
  ${C.cyan('CTS_WORKERS')}                    Precompile worker count ${C.dim('(0 = inline)')}
  ${C.cyan('NODE_OPTIONS')}                   Core runtime defaults outside Bun mode
  ${C.cyan('BUN_OPTIONS')}                    Bun startup flags, applied before explicit command flags
  ${C.cyan('BUN_CONFIG_REGISTRY')}            Default registry for Bun mode
  ${C.cyan('NPM_CONFIG_REGISTRY')}, ${C.cyan('NPM_TOKEN')}   npm registry URL and auth token (Bun registry options use public URLs only)
  ${C.cyan('DEBUG')}                          Debug categories: ${C.cyan('resolver, npm, jsr, lock, cjs, loader, config, stack, http, http.conn, http.fetch, debug, *')}
    `.trim());
}
