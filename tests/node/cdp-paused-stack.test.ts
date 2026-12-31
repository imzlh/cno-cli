import { ok, rejects, strictEqual } from 'node:assert'
import { fileURLToPath } from 'node:url'
import type { CallFrame, EvaluateResponse, GetPropertiesResponse } from '../../src/inspector/shared/cdp.ts'
import type { ExecutionContextDescription, ScriptParsedPayload } from '../../src/inspector/shared/wire.ts'
import { type CdpProcess, startCdpProcess } from '../_helpers/cdp-process.ts'

const PORT = 9241
const MULTI_CONTEXT_PORT = 9242

const WS_BUDGET_MS = 15_000
const STDOUT_BUDGET_MS = 30_000
// Cover both fresh and cached subprocess runs, with shorter inner deadlines.
const TEST_TIMEOUT_MS = 120_000

// Native separators must match the file path parsed from the target's stack.
const TARGET = fileURLToPath(new URL('./targets/cdp-pause-stack.target.ts', import.meta.url))
const MULTI_CONTEXT_TARGET = fileURLToPath(new URL('./targets/cdp-multicontext.target.ts', import.meta.url))

class ProtocolError extends Error {}

class WsSession {
	private readonly ws: WebSocket
	private nextId = 1
	private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
	private readonly notifications: Array<{ method: string; params: any }> = []
	private readonly waiters = new Set<(method: string, params: any) => boolean>()

	private constructor(ws: WebSocket) {
		this.ws = ws
		ws.addEventListener('message', (ev) => {
			const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
			if (typeof msg.id === 'number') {
				const pending = this.pending.get(msg.id)
				if (!pending) return
				this.pending.delete(msg.id)
				if (msg.error) pending.reject(new ProtocolError(msg.error.message || 'protocol error'))
				else pending.resolve(msg.result)
				return
			}
			if (typeof msg.method !== 'string') return
			for (const waiter of this.waiters) if (waiter(msg.method, msg.params)) return
			this.notifications.push({ method: msg.method, params: msg.params })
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
	command<Result = unknown>(method: string, params: Record<string, unknown> = {}): Promise<Result> {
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

	async waitFor(method: string, predicate: (params: any) => boolean = () => true): Promise<any> {
		const index = this.notifications.findIndex((item) => item.method === method && predicate(item.params))
		if (index !== -1) return this.notifications.splice(index, 1)[0]?.params
		return new Promise((resolve, reject) => {
			const waiter = (event: string, params: any) => {
				if (event !== method || !predicate(params)) return false
				this.waiters.delete(waiter)
				clearTimeout(timer)
				resolve(params)
				return true
			}
			const timer = setTimeout(() => {
				this.waiters.delete(waiter)
				reject(new Error(`no ${method} notification within ${WS_BUDGET_MS}ms`))
			}, WS_BUDGET_MS)
			this.waiters.add(waiter)
		})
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

Deno.test({ name: 'cdp: secondary Context frames and scripts stay isolated', timeout: TEST_TIMEOUT_MS }, async () => {
	const target = startCdpProcess(MULTI_CONTEXT_TARGET, MULTI_CONTEXT_PORT, 'inspect-wait')
	let session: WsSession | null = null
	try {
		const client = session = await WsSession.connect(await target.discoverWsUrl())
		await client.command('Debugger.enable')
		await client.command('Runtime.enable')
		await client.command('Runtime.addBinding', { name: 'cdpAllBinding' })
		await client.command('Runtime.addBinding', { name: 'cdpNamedBinding', executionContextName: 'registered page' })
		await client.command('Runtime.runIfWaitingForDebugger')

		const evaluate = async (selector: { callFrameId: string } | { contextId: number } | { uniqueContextId: string }, expression: string) => {
			const method = 'callFrameId' in selector ? 'Debugger.evaluateOnCallFrame' : 'Runtime.evaluate'
			const response = await client.command<EvaluateResponse>(method, { ...selector, expression, returnByValue: true })
			ok(!response.exceptionDetails, expression + ': ' + response.exceptionDetails?.text)
			return response.result.value
		}
		const setLocal = (callFrameId: string, variableName: string, value: number) =>
			client.command('Debugger.setVariableValue', { callFrameId, scopeNumber: 0, variableName, newValue: { value } })

		const { context: registered } = await client.waitFor('Runtime.executionContextCreated', (params) =>
			params.context.uniqueId === 'cdp-test-page') as { context: ExecutionContextDescription }
		const url = 'file:///cno-multicontext-debug.js'
		const first = await client.waitFor('Debugger.scriptParsed', (params) =>
			params.url === url && params.executionContextId === registered.id) as ScriptParsedPayload
		const second = await client.waitFor('Debugger.scriptParsed', (params) =>
			params.url === url && params.executionContextId !== registered.id) as ScriptParsedPayload
		ok(second.executionContextId && second.executionContextId > 1)
		ok(first.scriptId !== second.scriptId)
		const { context: automatic } = await client.waitFor('Runtime.executionContextCreated', (params) =>
			params.context.id === second.executionContextId) as { context: ExecutionContextDescription }
		for (const [index, context] of [registered, automatic].entries()) {
			const startup = await client.waitFor('Runtime.bindingCalled', (params) =>
				params.name === 'cdpAllBinding' && params.executionContextId === context.id)
			strictEqual(startup.payload, 'startup:' + index)
		}
		const namedStartup = await client.waitFor('Runtime.bindingCalled', (params) => params.name === 'cdpNamedBinding')
		strictEqual(namedStartup.executionContextId, registered.id)
		strictEqual(namedStartup.payload, 'registered startup')
		strictEqual(await evaluate({ contextId: automatic.id }, 'typeof cdpNamedBinding'), 'undefined')
		strictEqual(await evaluate({ contextId: 1 }, 'typeof cdpNamedBinding'), 'undefined')
		await evaluate({ contextId: 1 }, 'cdpAllBinding("host event")')
		const hostBinding = await client.waitFor('Runtime.bindingCalled', (params) => params.name === 'cdpAllBinding')
		strictEqual(hostBinding.executionContextId, 1)
		strictEqual(hostBinding.payload, 'host event')

		await client.command('Runtime.addBinding', { name: 'cdpScopedBinding', executionContextId: registered.id })
		strictEqual(await evaluate({ contextId: automatic.id }, 'typeof cdpScopedBinding'), 'undefined')
		strictEqual(await evaluate({ contextId: 1 }, 'typeof cdpScopedBinding'), 'undefined')
		strictEqual(await evaluate({ contextId: registered.id }, `
			Object.getPrototypeOf(cdpScopedBinding) === Function.prototype &&
			cdpScopedBinding.constructor === Function && cdpScopedBinding instanceof Function
		`), true)
		strictEqual(await evaluate({ contextId: registered.id }, `(() => {
			globalThis.bindingCoercions = 0
			try {
				cdpScopedBinding({ toString() { bindingCoercions++; return 'converted' } })
				return false
			} catch (error) {
				return error instanceof TypeError && bindingCoercions === 0
			}
		})()`), true)
		await evaluate({ contextId: registered.id }, 'cdpScopedBinding("scoped event")')
		const scopedBinding = await client.waitFor('Runtime.bindingCalled', (params) => params.name === 'cdpScopedBinding')
		strictEqual(scopedBinding.executionContextId, registered.id)
		strictEqual(scopedBinding.payload, 'scoped event')
		await rejects(client.command('Runtime.addBinding', {
			name: 'cdpUnknownBinding', executionContextId: Math.max(registered.id, automatic.id) + 1000,
		}), ProtocolError)
		strictEqual(await evaluate({ contextId: 1 }, 'typeof cdpUnknownBinding'), 'undefined')

		await evaluate({ contextId: registered.id }, 'globalThis.savedScopedBinding = cdpScopedBinding; cdpScopedBinding = 42')
		await client.command('Runtime.removeBinding', { name: 'cdpScopedBinding' })
		strictEqual(await evaluate({ contextId: registered.id }, 'cdpScopedBinding'), 42)
		await client.command('Runtime.addBinding', { name: 'cdpScopedBinding', executionContextId: registered.id })
		await evaluate({ contextId: registered.id }, 'savedScopedBinding("stale generation"); cdpScopedBinding("replacement event")')
		const replacement = await client.waitFor('Runtime.bindingCalled', (params) => params.name === 'cdpScopedBinding')
		strictEqual(replacement.executionContextId, registered.id)
		strictEqual(replacement.payload, 'replacement event')
		await evaluate({ contextId: registered.id }, 'globalThis.latestScopedBinding = cdpScopedBinding')
		await client.command('Runtime.removeBinding', { name: 'cdpScopedBinding' })
		strictEqual(await evaluate({ contextId: registered.id }, 'cdpScopedBinding === latestScopedBinding'), true)

		const { scriptSource } = await client.command<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId: second.scriptId })
		ok(scriptSource.includes('let secret = 43'))
		strictEqual(second.isModule, false)
		strictEqual(second.length, scriptSource.length)
		strictEqual(second.endLine, scriptSource.split('\n').length - 1)
		const lineNumber = scriptSource.split('\n').findIndex(line => line.includes('secret += details.offset'))
		ok(lineNumber >= 0)
		const { breakpointId } = await client.command<{ breakpointId: string }>('Debugger.setBreakpoint', {
			location: { scriptId: second.scriptId, lineNumber },
		})
		await client.command('Debugger.setPauseOnExceptions', { state: 'all' })
		await client.command('Pages.run')

		let previous: CallFrame | undefined
		for (const [index, context] of [registered, automatic].entries()) {
			const { callFrames, hitBreakpoints } = await client.waitFor('Debugger.paused') as { callFrames: CallFrame[]; hitBreakpoints: string[] }
			const top = callFrames[0]
			ok(top?.callFrameId)
			strictEqual(top.functionName, 'pageWork')
			strictEqual(top.location.scriptId, index === 0 ? first.scriptId : second.scriptId)
			strictEqual(top.executionContextId, context.id)
			strictEqual(await evaluate({ contextId: 1 }, 'globalThis.pageValue'), -1)
			strictEqual(await evaluate({ contextId: context.id }, 'globalThis.pageValue'), 40 + index)
			strictEqual(await evaluate({ uniqueContextId: context.uniqueId }, 'globalThis.pageValue'), 40 + index)
			await evaluate({ contextId: context.id }, `cdpAllBinding('paused:${index}')`)
			const binding = await client.waitFor('Runtime.bindingCalled', (params) => params.name === 'cdpAllBinding')
			strictEqual(binding.executionContextId, context.id)
			strictEqual(binding.payload, 'paused:' + index)
			const called = await client.command<EvaluateResponse>('Runtime.callFunctionOn', {
				executionContextId: context.id, returnByValue: true,
				functionDeclaration: 'function(data) { return data instanceof Object && data.nested instanceof Array && this === globalThis }',
				arguments: [{ value: { nested: [] } }],
			})
			strictEqual(called.exceptionDetails, undefined)
			strictEqual(called.result.value, true)
			const compiled = await client.command<{ scriptId: string }>('Runtime.compileScript', {
				executionContextId: context.id, persistScript: true,
				expression: 'globalThis.compiledValue = pageValue + 1; compiledValue',
				sourceURL: 'file:///native-paused-compile.js',
			})
			ok(compiled.scriptId)
			strictEqual(await evaluate({ contextId: context.id }, 'typeof compiledValue'), 'undefined')
			const run = await client.command<EvaluateResponse>('Runtime.runScript', {
				scriptId: compiled.scriptId, executionContextId: context.id, returnByValue: true,
			})
			strictEqual(run.exceptionDetails, undefined)
			strictEqual(run.result.value, 41 + index)

			if (!previous) {
				strictEqual(hitBreakpoints.length, 0)
				strictEqual(context.name, 'registered page')
				strictEqual(await evaluate({ contextId: context.id }, 'globalThis.registeredId'), context.id)
				const source = await client.command<{ scriptSource: string }>('Debugger.getScriptSource', { scriptId: first.scriptId })
				ok(source.scriptSource.includes('let secret = 42'))
			} else {
				strictEqual(top.location.lineNumber, lineNumber)
				strictEqual(hitBreakpoints.length, 1)
				strictEqual(hitBreakpoints[0], breakpointId)
				ok(previous.callFrameId !== top.callFrameId)
				await client.waitFor('Runtime.executionContextDestroyed', (params) => params.executionContextId === previous?.executionContextId)
				await rejects(client.command('Debugger.getScriptSource', { scriptId: first.scriptId }), ProtocolError)
				await rejects(evaluate({ uniqueContextId: 'cdp-test-page' }, 'globalThis.pageValue'), ProtocolError)
				await rejects(evaluate({ contextId: previous.executionContextId! }, 'globalThis.pageValue'), ProtocolError)
				strictEqual(await evaluate({ contextId: 1 }, 'globalThis.firstResult'), 66)
			}

			const invalid = previous?.callFrameId ?? 'not-a-frame'
			await rejects(evaluate({ callFrameId: invalid }, 'secret'), ProtocolError)
			await rejects(setLocal(invalid, 'secret', 999), ProtocolError)
			const frame = { callFrameId: top.callFrameId }
			strictEqual(await evaluate(frame, 'secret + details.offset'), 52 + index)
			const localScope = top.scopeChain.find(scope => scope.type === 'local')
			ok(localScope?.object.objectId)
			const locals = await client.command<GetPropertiesResponse>('Runtime.getProperties', { objectId: localScope.object.objectId })
			const detailsId = locals.result.find(property => property.name === 'details')?.value?.objectId
			ok(detailsId)
			const details = await client.command<GetPropertiesResponse>('Runtime.getProperties', { objectId: detailsId })
			strictEqual(details.result.find(property => property.name === 'offset')?.value?.value, 10)
			await setLocal(top.callFrameId, 'secret', 50 + index)
			strictEqual(await evaluate(frame, 'secret'), 50 + index)

			const caller = callFrames.find(entry => entry.functionName === 'runPage')
			ok(caller)
			strictEqual(caller.executionContextId, 1)
			const callerFrame = { callFrameId: caller.callFrameId }
			strictEqual(await evaluate(callerFrame, 'callerValue + globalThis.pageValue'), 4)
			await setLocal(caller.callFrameId, 'callerValue', 6)
			strictEqual(await evaluate(callerFrame, 'callerValue'), 6)
			previous = top
			if (index === 0) await client.command('Debugger.resume')
			else {
				await client.command('Debugger.stepOver')
				const next = await client.waitFor('Debugger.paused') as { callFrames: CallFrame[]; reason: string }
				strictEqual(next.reason, 'step')
				const stepped = next.callFrames[0]
				ok(stepped)
				strictEqual(stepped.location.scriptId, second.scriptId)
				strictEqual(await evaluate({ callFrameId: stepped.callFrameId }, 'secret'), 61)
				await rejects(setLocal(top.callFrameId, 'secret', 999), ProtocolError)
				await rejects(client.command('Runtime.getProperties', { objectId: detailsId }), ProtocolError)
			}
		}
	} finally {
		try { await session?.command('Debugger.resume') } catch {}
		session?.close()
		await target.stop()
	}
})
