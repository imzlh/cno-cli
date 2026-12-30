import { ok, strictEqual } from 'node:assert'
import { fileURLToPath } from 'node:url'
import { type CdpProcess, sleep, startCdpProcess } from '../_helpers/cdp-process.ts'

const PORT = 9241

const WS_BUDGET_MS = 15_000
const STDOUT_BUDGET_MS = 30_000
// Cover both fresh and cached subprocess runs, with shorter inner deadlines.
const TEST_TIMEOUT_MS = 120_000

// Native separators must match the file path parsed from the target's stack.
const TARGET = fileURLToPath(new URL('./targets/cdp-pause-stack.target.ts', import.meta.url))

class WsSession {
	private readonly ws: WebSocket
	private nextId = 1
	private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
	private readonly notifications: Array<{ method: string; params: any }> = []

	private constructor(ws: WebSocket) {
		this.ws = ws
		ws.addEventListener('message', (ev) => {
			const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
			if (typeof msg.id === 'number') {
				const pending = this.pending.get(msg.id)
				if (!pending) return
				this.pending.delete(msg.id)
				if (msg.error) pending.reject(new Error(msg.error.message || 'protocol error'))
				else pending.resolve(msg.result)
				return
			}
			if (typeof msg.method === 'string') this.notifications.push({ method: msg.method, params: msg.params })
		})
	}

	static async connect(wsUrl: string): Promise<WsSession> {
		const ws = new WebSocket(wsUrl)
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`ws open to ${wsUrl} not completed within ${WS_BUDGET_MS}ms`)), WS_BUDGET_MS)
			ws.addEventListener('open', () => {
				clearTimeout(timer)
				resolve()
			}, { once: true })
			ws.addEventListener('error', () => {
				clearTimeout(timer)
				reject(new Error(`WebSocket to ${wsUrl} failed`))
			}, { once: true })
		})
		return new WsSession(ws)
	}

	/** Every command carries its own deadline; an unanswered one otherwise hangs until the harness kills the test. */
	command(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const id = this.nextId++
			const timer = setTimeout(() => {
				this.pending.delete(id)
				reject(new Error(`no reply to ${method} (id ${id}) within ${WS_BUDGET_MS}ms`))
			}, WS_BUDGET_MS)
			const settle = (fn: (value: any) => void) => (value: any) => {
				clearTimeout(timer)
				fn(value)
			}
			this.pending.set(id, { resolve: settle(resolve), reject: settle(reject) })
			this.ws.send(JSON.stringify({ id, method, params }))
		})
	}

	async waitFor(method: string): Promise<any> {
		const deadline = Date.now() + WS_BUDGET_MS
		while (Date.now() < deadline) {
			const index = this.notifications.findIndex((item) => item.method === method)
			if (index !== -1) {
				const [found] = this.notifications.splice(index, 1)
				return found?.params
			}
			await sleep(20)
		}
		throw new Error(`no ${method} notification within ${WS_BUDGET_MS}ms`)
	}

	close(): void {
		try { this.ws.close() } catch {}
	}
}

/**
 * Resolve on the target's EXPECTED_FRAME line. Rejects on an early exit or a spawn
 * failure so those report their real cause instead of stalling until the outer timeout.
 */
function waitForExpectedFrame(target: CdpProcess): Promise<{ functionName: string; filePath: string; line: number }> {
	const child = target.proc
	return new Promise((resolve, reject) => {
		let stdout = ''
		const timer = setTimeout(
			() => reject(new Error(`no EXPECTED_FRAME on stdout within ${STDOUT_BUDGET_MS}ms; got:\n${stdout}`)),
			STDOUT_BUDGET_MS,
		)
		child.on('error', () => {
			clearTimeout(timer)
			reject(target.failure)
		})
		child.stdout?.on('data', (chunk) => {
			stdout += String(chunk)
			for (const line of stdout.split('\n')) {
				const match = line.match(/^EXPECTED_FRAME\s+(.+)$/)
				if (!match) continue
				clearTimeout(timer)
				resolve(JSON.parse(match[1] ?? '{}'))
				return
			}
		})
		child.on('exit', (code: number | null, signal: string | null) => {
			clearTimeout(timer)
			reject(new Error(`child exited before EXPECTED_FRAME (code=${code}, signal=${signal}):\n${stdout}`))
		})
	})
}

interface PausedFrame {
	functionName?: string
	scriptId?: string
	line: number
}

async function runPauseOnce(): Promise<PausedFrame> {
	const target = startCdpProcess(TARGET, PORT, 'inspect-wait')

	let session: WsSession | null = null
	try {
		const expectedPromise = waitForExpectedFrame(target)
		// Mark the rejection observed. If discovery fails first, nothing ever awaits this
		// promise, and stop() then makes it reject with "child exited" -- which would
		// escape as an unhandled rejection and bury the real failure in the log. A second
		// handler does not consume the rejection: the Promise.all below still sees it.
		void expectedPromise.catch(() => {})
		const wsUrl = await target.discoverWsUrl()
		session = await WsSession.connect(wsUrl)
		await session.command('Debugger.enable')
		await session.command('Runtime.enable')
		await session.command('Runtime.runIfWaitingForDebugger')

		const [expected, paused] = await Promise.all([
			expectedPromise,
			session.waitFor('Debugger.paused'),
		]) as [
			{ functionName: string; filePath: string; line: number },
			{ callFrames?: Array<{ callFrameId: string; functionName?: string; location?: { scriptId?: string; lineNumber?: number } }> },
		]

		const top = paused.callFrames?.[0]
		ok(top)
		strictEqual(top.functionName, expected.functionName)
		strictEqual(top.location?.scriptId, expected.filePath)
		strictEqual((top.location?.lineNumber ?? -999) + 1, expected.line)

		for (const expression of ['sentinel', '({ await: sentinel }).await', 'sentinel + "await".length - 5', '/* await */ sentinel']) {
			const local = await session.command('Debugger.evaluateOnCallFrame', {
				callFrameId: top.callFrameId, expression, returnByValue: true,
			}) as { result?: { value?: unknown } }
			strictEqual(local.result?.value, 42, expression + ': ' + JSON.stringify(local))
		}
		const nested = await session.command('Debugger.evaluateOnCallFrame', {
			callFrameId: top.callFrameId, expression: '(async () => await sentinel)',
		}) as { result?: { type?: string } }
		strictEqual(nested.result?.type, 'function')
		const pending = await session.command('Debugger.evaluateOnCallFrame', {
			callFrameId: top.callFrameId, expression: '(async () => { await 0; sentinel = 99 })()',
		}) as { result?: { subtype?: string; objectId?: string } }
		strictEqual(pending.result?.subtype, 'promise')
		ok(pending.result?.objectId)
		for (const expression of ['sentinel = 99; await Promise.resolve(sentinel)', 'sentinel = 99; for await (const value of []) {}']) {
			const rejected = await session.command('Debugger.evaluateOnCallFrame', {
				callFrameId: top.callFrameId, expression, returnByValue: true,
			}) as { result?: { value?: unknown; className?: string }; exceptionDetails?: { text?: string } }
			ok(rejected.exceptionDetails, expression)
			strictEqual(rejected.result?.className, 'SyntaxError')
		}
		const unchanged = await session.command('Debugger.evaluateOnCallFrame', {
			callFrameId: top.callFrameId, expression: 'sentinel', returnByValue: true,
		}) as { result?: { value?: unknown } }
		strictEqual(unchanged.result?.value, 42, 'invalid asynchronous syntax must not run the prefix')
		await session.command('Debugger.setVariableValue', {
			callFrameId: top.callFrameId, scopeNumber: 0, variableName: 'sentinel', newValue: { value: 43 },
		})
		const updated = await session.command('Debugger.evaluateOnCallFrame', {
			callFrameId: top.callFrameId, expression: 'sentinel', returnByValue: true,
		}) as { result?: { value?: unknown } }
		strictEqual(updated.result?.value, 43, 'paused mutation must update the user frame local')

		return {
			functionName: top.functionName,
			scriptId: top.location?.scriptId,
			line: (top.location?.lineNumber ?? -999) + 1,
		}
	} finally {
		try { await session?.command('Debugger.resume') } catch {}
		session?.close()
		await target.stop()
	}
}

Deno.test({ name: 'cdp: paused top frame matches Error.stack call site', timeout: TEST_TIMEOUT_MS }, async () => {
	// Run twice against the same target path: the first run compiles fresh
	// (cold .jsc cache), the second hits the just-written .jsc cache. Both
	// must report the identical paused location -- regression test for a bug
	// where the cached-bytecode run reported a line 2 off from the fresh run
	// (see JS_WriteFunctionTag's pc2line remap in quickjs.c).
	const cold = await runPauseOnce()
	const cached = await runPauseOnce()
	strictEqual(cached.line, cold.line)
	strictEqual(cached.scriptId, cold.scriptId)
	strictEqual(cached.functionName, cold.functionName)
})
