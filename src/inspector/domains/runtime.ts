/**
 * Runtime CDP domain (worker): console evaluation, the execution context and
 * host bindings. Evaluation is delegated to the main thread.
 */

import type { RuntimeAwaitPromiseParams } from '../shared/cdp'
import type { RpcParams } from '../shared/rpc-contract'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import type { CDPDispatcher, EmitEvent } from '../worker/dispatcher'
import { optionalString, requiredString } from './params'
import { isSideEffectFree, sideEffectException } from './side-effect'
import { buildConsoleStackTrace, consoleAPICalledType } from '../shared/console-utils'
import { getMemoryTier } from '../../../cno/src/utils/memory-tier'
import type { ConsolePayload } from '../shared/wire'

/** Messages held until `Runtime.enable`, bounded to avoid leaking. */
const MAX_CONSOLE_BACKLOG = { low: 100, normal: 300, high: 500 }[getMemoryTier()] ?? 300

export class RuntimeDomain {
	private enabled = false
	private activeBindings = new Set<string>()
	private consoleBacklog: ConsolePayload[] = []

	constructor(
		dispatcher: CDPDispatcher,
		private readonly event: EmitEvent,
		private readonly rpc: WorkerEndpoint,
	) {
		dispatcher.register('Runtime.enable', () => {
			this.enabled = true
			this.event('Runtime.executionContextCreated', {
				context: { id: 1, origin: '', name: 'cno', uniqueId: '1', auxData: { isDefault: true } },
			})
			// Replay console output produced before the frontend enabled the domain:
			// modern DevTools reads Runtime.consoleAPICalled and treats the Console
			// domain as deprecated, so its backlog alone never surfaced.
			const backlog = this.consoleBacklog
			this.consoleBacklog = []
			for (const payload of backlog) this.emitConsoleAPICalled(payload)
			return {}
		})
		dispatcher.register('Runtime.disable', () => {
			this.enabled = false
			this.rpc.notify('releaseObjectGroup', { objectGroup: 'console' })
			return this.rpc.call('releaseObjectGroup', { objectGroup: 'runtime' })
		})
		dispatcher.register('Runtime.runIfWaitingForDebugger', () => this.rpc.call('runtimeReady', {}))
		// CDP: discards collected console entries. Console arguments are interned
		// into the 'console' object group, which nothing else ever releases.
		dispatcher.register('Runtime.discardConsoleEntries', () =>
			this.rpc.call('releaseObjectGroup', { objectGroup: 'console' }))

		dispatcher.register('Runtime.evaluate', (p) => {
			const q = p as RpcParams['evaluate']
			if (q.throwOnSideEffect && !isSideEffectFree(q.expression)) return sideEffectException()
			const isPaused = this.rpc.isPaused()
			return this.rpc.call('evaluate', {
				expression: q.expression,
				objectGroup: q.objectGroup,
				generatePreview: q.generatePreview,
				returnByValue: q.returnByValue,
				awaitPromise: q.awaitPromise,
				paused: isPaused,
				callFrameId: 0,
			})
		})

		dispatcher.register('Runtime.getProperties', (p) => {
			const q = p as RpcParams['getProperties']
			return this.rpc.call('getProperties', {
				objectId: q.objectId,
				ownProperties: q.ownProperties,
				accessorPropertiesOnly: q.accessorPropertiesOnly,
				generatePreview: q.generatePreview,
			})
		})

		dispatcher.register('Runtime.releaseObject', (p) => this.rpc.call('releaseObject', { objectId: requiredString(p, 'objectId') }))
		dispatcher.register('Runtime.releaseObjectGroup', (p) => {
			const group = optionalString(p, 'objectGroup') || optionalString(p, 'objectGroupName') || 'runtime'
			return this.rpc.call('releaseObjectGroup', { objectGroup: group })
		})

		dispatcher.register('Runtime.callFunctionOn', (p) => {
			const q = p as RpcParams['callFunctionOn']
			if (q.throwOnSideEffect && !isSideEffectFree(q.functionDeclaration)) return sideEffectException()
			const isPaused = this.rpc.isPaused()
			return this.rpc.call('callFunctionOn', {
				objectId: q.objectId,
				functionDeclaration: q.functionDeclaration,
				arguments: q.arguments,
				awaitPromise: q.awaitPromise,
				returnByValue: q.returnByValue,
				generatePreview: q.generatePreview,
				objectGroup: q.objectGroup,
				paused: isPaused,
			})
		})

		dispatcher.register('Runtime.compileScript', (p) => {
			const q = p as RpcParams['compileScript']
			// `expression` is required by the CDP contract; without the check a
			// missing one compiled `export default (undefined)` and answered with a
			// usable-looking scriptId.
			requiredString(p, 'expression')
			return this.rpc.call('compileScript', {
				expression: q.expression,
				sourceURL: q.sourceURL,
				persistScript: q.persistScript,
			})
		})
		dispatcher.register('Runtime.runScript', (p) => {
			const q = p as RpcParams['runScript']
			return this.rpc.call('runScript', {
				scriptId: q.scriptId,
				objectGroup: q.objectGroup,
				returnByValue: q.returnByValue,
				generatePreview: q.generatePreview,
				awaitPromise: q.awaitPromise,
				paused: this.rpc.isPaused(),
			})
		})

		dispatcher.register('Runtime.globalLexicalScopeNames', () => this.rpc.call('globalLexicalScopeNames', {}))
		dispatcher.register('Runtime.getHeapUsage', () => this.rpc.call('getHeapUsage', {}))
		dispatcher.register('Runtime.getIsolateId', () => ({ id: 'cno-isolate-1' }))

		// Stubs.
		dispatcher.register('Runtime.awaitPromise', (p) => {
			const q = p as RuntimeAwaitPromiseParams
			const promiseObjectId = q.promiseObjectId ?? q.objectId
			if (promiseObjectId) return this.rpc.call('awaitPromise', {
				promiseObjectId,
				objectGroup: q.objectGroup,
				returnByValue: q.returnByValue,
				generatePreview: q.generatePreview,
				paused: this.rpc.isPaused(),
			})
			return { result: { type: 'undefined' } }
		})
		dispatcher.register('Runtime.queryObjects', (p) => {
			const q = p as RpcParams['queryObjects']
			return this.rpc.call('queryObjects', {
				prototypeObjectId: q.prototypeObjectId,
				objectGroup: q.objectGroup,
			})
		})
		dispatcher.registerNoop(
			'Runtime.terminateExecution', 'Runtime.setMaxCallStackSizeToCapture',
			'Runtime.setCustomObjectFormatterEnabled',
		)

		dispatcher.register('Runtime.addBinding', (p) => {
			const name = requiredString(p, 'name')
			this.activeBindings.add(name)
			return this.rpc.call('addBinding', { name })
		})
		dispatcher.register('Runtime.removeBinding', (p) => {
			const name = requiredString(p, 'name')
			this.activeBindings.delete(name)
			return this.rpc.call('removeBinding', { name })
		})
	}

	onBindingCalled(name: string, payload: string): void {
		if (!this.activeBindings.has(name)) return
		this.event('Runtime.bindingCalled', { name, payload, executionContextId: 1 })
	}

	/** Buffer console output until Runtime.enable, then emit Runtime.consoleAPICalled. */
	onConsole(payload: ConsolePayload): void {
		if (this.enabled) {
			this.emitConsoleAPICalled(payload)
			return
		}
		if (this.consoleBacklog.length >= MAX_CONSOLE_BACKLOG) this.consoleBacklog.shift()
		this.consoleBacklog.push(payload)
	}

	private emitConsoleAPICalled(payload: ConsolePayload): void {
		this.event('Runtime.consoleAPICalled', {
			type: consoleAPICalledType(payload.method),
			args: payload.args,
			executionContextId: 1,
			timestamp: payload.timestamp,
			stackTrace: buildConsoleStackTrace(payload.callFrames),
		})
	}

	setConnected(connected: boolean): void {
		if (connected) return
		// `enabled` is per-session state in V8: leaving it set would emit into a
		// dead sink and drop everything a reattaching frontend missed.
		this.enabled = false
		this.rpc.notify('releaseObjectGroup', { objectGroup: 'console' })
		this.rpc.notify('releaseObjectGroup', { objectGroup: 'runtime' })
	}
}
