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

export function showVersion(): void {
    console.log(`cno ${version}${compilerRevision ? ` (CTS ${compilerRevision.slice(0, 12)})` : ''}`);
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

  ${C.dim(`If the first argument is a file path, ${C.cyan('cno run')} is implied.`)}

${C.bold('COMMON OPTIONS')}
  ${C.cyan('--cache-dir')}=${C.dim('<path>')}             Cache directory ${C.dim('(default: ~/.cts)')}
  ${C.cyan('--lock-dir')}=${C.dim('<path>')}              Override the ${C.cyan('cts.lock')} directory
  ${C.cyan('--no-lock')}                      Disable lock file
  ${C.cyan('--frozen')}                       Fail if any import is missing from lock
  ${C.cyan('--reload')}, ${C.cyan('-r')}                   Pre-cache the dependency graph ${C.dim('(alias of --precache; does NOT invalidate the cache)')}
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

${C.bold('CORE OPTIONS (before the command)')}
  ${C.cyan('--memory-limit')}=${C.dim('<size>')}          e.g. ${C.cyan('256MB')}, ${C.cyan('1GB')}
  ${C.cyan('--max-stack-size')}=${C.dim('<size>')}        e.g. ${C.cyan('4MB')}
  ${C.cyan('--max-old-space-size')}=${C.dim('<MB>')}      Node-compatible memory limit
  ${C.cyan('--v8-flags')}=${C.dim('<flags>')}             Supports --max-old-space-size
  ${C.cyan('--require')}, ${C.cyan('--import')}=${C.dim('<module>')}   Node-style preload ${C.dim('(repeatable; also read from NODE_OPTIONS)')}
  ${C.cyan('--loader')}=${C.dim('<module>')}              Accepted with a warning; loader hooks are not implemented
  ${C.cyan('--conditions')}=${C.dim('<list>')}, ${C.cyan('-C')} ${C.dim('<list>')}  Extra package.json export conditions
  ${C.dim(`Example: ${C.cyan('cno --require=./init.cjs run app.ts')}`)}

${C.bold('RUN OPTIONS')}
  ${C.cyan('--cwd')}=${C.dim('<path>')}                   Working directory for the file or task ${C.dim('(run/task only; before the entry)')}
  ${C.cyan('--ext')}=${C.dim('<lang>')}                   Language for an extensionless entry or ${C.cyan('-')} ${C.dim('(default: ts)')}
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
  ${C.cyan('NODE_OPTIONS')}                   Core runtime options, applied before CLI ones
  ${C.cyan('NPM_CONFIG_REGISTRY')}, ${C.cyan('NPM_TOKEN')}   npm registry URL and auth token
  ${C.cyan('DEBUG')}                          Debug categories: ${C.cyan('resolver, npm, jsr, lock, cjs, loader, config, stack, http, http.conn, http.fetch, debug, *')}
    `.trim());
}
