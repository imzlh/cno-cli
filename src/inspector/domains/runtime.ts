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
import type { ExecutionContextDescription, HostState } from '../shared/wire'
import { CDPError, CdpErrorCode } from '../shared/errors'

/** Messages held until `Runtime.enable`, bounded to avoid leaking. */
const MAX_CONSOLE_BACKLOG = { low: 100, normal: 300, high: 500 }[getMemoryTier()] ?? 300

const DEFAULT_CONTEXT: ExecutionContextDescription = {
	id: 1,
	uniqueId: '1',
	origin: '',
	name: 'cno',
	auxData: { isDefault: true },
}

export class RuntimeDomain {
	private enabled = false
	private activeBindings = new Set<string>()
	private consoleBacklog: ConsolePayload[] = []
	private contexts = new Map<number, ExecutionContextDescription>([[DEFAULT_CONTEXT.id, DEFAULT_CONTEXT]])
	private uniqueContexts = new Map<string, number>([[DEFAULT_CONTEXT.uniqueId, DEFAULT_CONTEXT.id]])

	constructor(
		dispatcher: CDPDispatcher,
		private readonly event: EmitEvent,
		private readonly rpc: WorkerEndpoint,
		private readonly clearConsoleEntries?: (executionContextId?: number) => void,
	) {
		dispatcher.register('Runtime.enable', () => {
			const wasEnabled = this.enabled
			this.enabled = true
			if (!wasEnabled) this.emitAllContexts()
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
		dispatcher.register('Runtime.discardConsoleEntries', () => {
			this.consoleBacklog.length = 0
			this.clearConsoleEntries?.()
			return this.rpc.call('releaseObjectGroup', { objectGroup: 'console' })
		})

		dispatcher.register('Runtime.evaluate', (p) => {
			const q = p as unknown as RpcParams['evaluate']
			this.requireContext(q)
			if (q.throwOnSideEffect && !isSideEffectFree(q.expression)) return sideEffectException()
			const isPaused = this.rpc.isPaused()
			return this.rpc.call('evaluate', {
				contextId: q.contextId,
				uniqueContextId: q.uniqueContextId,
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
			const q = p as unknown as RpcParams['callFunctionOn']
			this.requireContext(q)
			if (q.throwOnSideEffect && !isSideEffectFree(q.functionDeclaration)) return sideEffectException()
			const isPaused = this.rpc.isPaused()
			return this.rpc.call('callFunctionOn', {
				contextId: q.contextId,
				uniqueContextId: q.uniqueContextId,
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
			const q = p as unknown as RpcParams['compileScript']
			// `expression` is required by the CDP contract; without the check a
			// missing one compiled `export default (undefined)` and answered with a
			// usable-looking scriptId.
			requiredString(p, 'expression')
			this.requireContext(q)
			return this.rpc.call('compileScript', {
				contextId: q.contextId,
				uniqueContextId: q.uniqueContextId,
				expression: q.expression,
				sourceURL: q.sourceURL,
				persistScript: q.persistScript,
			})
		})
		dispatcher.register('Runtime.runScript', (p) => {
			const q = p as unknown as RpcParams['runScript']
			this.requireContext(q)
			return this.rpc.call('runScript', {
				contextId: q.contextId,
				uniqueContextId: q.uniqueContextId,
				scriptId: q.scriptId,
				objectGroup: q.objectGroup,
				returnByValue: q.returnByValue,
				generatePreview: q.generatePreview,
				awaitPromise: q.awaitPromise,
				paused: this.rpc.isPaused(),
			})
		})

		dispatcher.register('Runtime.globalLexicalScopeNames', (p) => {
			const q = p as RpcParams['globalLexicalScopeNames']
			this.requireContext(q)
			return this.rpc.call('globalLexicalScopeNames', {
				contextId: q.contextId,
				uniqueContextId: q.uniqueContextId,
			})
		})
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

	onBindingCalled(name: string, payload: string, executionContextId?: number): void {
		if (!this.activeBindings.has(name)) return
		const id = executionContextId ?? DEFAULT_CONTEXT.id
		if (!this.contexts.has(id)) return
		this.event('Runtime.bindingCalled', { name, payload, executionContextId: id })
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
		const executionContextId = payload.executionContextId ?? DEFAULT_CONTEXT.id
		if (!this.contexts.has(executionContextId)) return
		this.event('Runtime.consoleAPICalled', {
			type: consoleAPICalledType(payload.method),
			args: payload.args,
			executionContextId,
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

	/** Replace the host supplied execution-context registry. */
	setHostState(state: HostState): void {
		const next = new Map<number, ExecutionContextDescription>()
		const nextUnique = new Map<string, number>()
		for (const raw of state.contexts) {
			if (!Number.isInteger(raw.id) || raw.id <= 0 || typeof raw.uniqueId !== 'string' || raw.uniqueId.length === 0) continue
			if (raw.id === DEFAULT_CONTEXT.id) continue
			if (next.has(raw.id) || nextUnique.has(raw.uniqueId)) continue
			const context: ExecutionContextDescription = {
				id: raw.id,
				uniqueId: raw.uniqueId,
				origin: raw.origin ?? '',
				name: raw.name ?? '',
				auxData: raw.auxData ?? {},
			}
			next.set(context.id, context)
			nextUnique.set(context.uniqueId, context.id)
		}
		if (!next.has(DEFAULT_CONTEXT.id)) {
			next.set(DEFAULT_CONTEXT.id, DEFAULT_CONTEXT)
			nextUnique.set(DEFAULT_CONTEXT.uniqueId, DEFAULT_CONTEXT.id)
		}
		const previousContexts = this.contexts
		for (const [id, previous] of previousContexts) {
			const current = next.get(id)
			if (!current || current.uniqueId !== previous.uniqueId) {
				this.consoleBacklog = this.consoleBacklog.filter(entry => entry.executionContextId !== id)
				this.clearConsoleEntries?.(id)
				if (this.enabled) this.event('Runtime.executionContextDestroyed', { executionContextId: id })
			}
		}
		if (!this.enabled) {
			this.contexts = next
			this.uniqueContexts = nextUnique
			return
		}
		this.contexts = next
		this.uniqueContexts = nextUnique
		for (const [id, current] of next) {
			const previous = previousContexts.get(id)
			if (!previous || previous.uniqueId !== current.uniqueId) this.emitContextCreated(current)
		}
	}

	/** Replace the host supplied execution-context registry. */
	setContexts(contexts: readonly ExecutionContextDescription[]): void {
		const next = new Map<number, ExecutionContextDescription>()
		const nextUnique = new Map<string, number>()
		next.set(DEFAULT_CONTEXT.id, DEFAULT_CONTEXT)
		nextUnique.set(DEFAULT_CONTEXT.uniqueId, DEFAULT_CONTEXT.id)
		for (const context of contexts) {
			if (!Number.isInteger(context.id) || context.id <= 0 || context.id === DEFAULT_CONTEXT.id) continue
			if (typeof context.uniqueId !== 'string' || context.uniqueId.length === 0) continue
			if (next.has(context.id) || nextUnique.has(context.uniqueId)) continue
			const normalized: ExecutionContextDescription = {
				id: context.id,
				uniqueId: context.uniqueId,
				origin: context.origin ?? '',
				name: context.name ?? '',
				auxData: context.auxData ?? {},
			}
			next.set(normalized.id, normalized)
			nextUnique.set(normalized.uniqueId, normalized.id)
		}
		if (this.enabled) this.event('Runtime.executionContextsCleared', {})
		this.contexts = next
		this.uniqueContexts = nextUnique
		if (this.enabled) this.emitAllContexts()
	}

	/** Add one context and emit its lifecycle event when Runtime is enabled. */
	addContext(context: ExecutionContextDescription): boolean {
		if (!Number.isInteger(context.id) || context.id <= 0 || this.contexts.has(context.id)) return false
		if (!context.uniqueId || this.uniqueContexts.has(context.uniqueId)) return false
		const normalized: ExecutionContextDescription = {
			id: context.id,
			uniqueId: context.uniqueId,
			origin: context.origin ?? '',
			name: context.name ?? '',
			auxData: context.auxData ?? {},
		}
		this.contexts.set(normalized.id, normalized)
		this.uniqueContexts.set(normalized.uniqueId, normalized.id)
		if (this.enabled) this.emitContextCreated(normalized)
		return true
	}

	/** Remove a context; the default CNO context is process owned. */
	removeContext(contextId: number): boolean {
		if (contextId === DEFAULT_CONTEXT.id || !this.contexts.has(contextId)) return false
		const context = this.contexts.get(contextId)!
		this.contexts.delete(contextId)
		this.uniqueContexts.delete(context.uniqueId)
		this.consoleBacklog = this.consoleBacklog.filter(entry => entry.executionContextId !== contextId)
		this.clearConsoleEntries?.(contextId)
		if (this.enabled) this.event('Runtime.executionContextDestroyed', { executionContextId: contextId })
		return true
	}

	private emitAllContexts(): void {
		for (const context of this.contexts.values()) this.emitContextCreated(context)
	}

	private emitContextCreated(context: ExecutionContextDescription): void {
		this.event('Runtime.executionContextCreated', { context })
	}

	private requireContext(selector: { contextId?: number; uniqueContextId?: string }): ExecutionContextDescription {
		if (selector.contextId !== undefined && (!Number.isInteger(selector.contextId) || selector.contextId <= 0)) {
			throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'contextId' must be a positive integer")
		}
		if (selector.uniqueContextId !== undefined && typeof selector.uniqueContextId !== 'string') {
			throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'uniqueContextId' must be a string")
		}
		const byId = selector.contextId === undefined ? undefined : this.contexts.get(selector.contextId)
		const byUnique = selector.uniqueContextId === undefined ? undefined : this.uniqueContexts.get(selector.uniqueContextId)
		if (selector.contextId !== undefined && byId === undefined) {
			throw new CDPError(CdpErrorCode.ServerError, 'Cannot find execution context with id ' + selector.contextId)
		}
		if (selector.uniqueContextId !== undefined && byUnique === undefined) {
			throw new CDPError(CdpErrorCode.ServerError, 'Cannot find execution context with unique id ' + selector.uniqueContextId)
		}
		if (byId !== undefined && byUnique !== undefined && byId.id !== byUnique) {
			throw new CDPError(CdpErrorCode.InvalidParams, 'contextId and uniqueContextId identify different execution contexts')
		}
		return byId ?? (byUnique === undefined ? DEFAULT_CONTEXT : this.contexts.get(byUnique)!)
	}
}
