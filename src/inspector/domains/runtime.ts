/**
 * Runtime CDP domain (worker): console evaluation, the execution context and
 * host bindings. Evaluation is delegated to the main thread.
 */

import type { RuntimeAwaitPromiseParams } from '../shared/cdp'
import type { ContextSelector, RpcParams } from '../shared/rpc-contract'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import type { CDPDispatcher, EmitEvent } from '../worker/dispatcher'
import { optionalString, requiredString } from './params'
import { isSideEffectFree, sideEffectException } from './side-effect'
import { buildConsoleStackTrace, consoleAPICalledType } from '../shared/console-utils'
import { getMemoryTier } from '../../../cno/src/utils/memory-tier'
import type { ConsolePayload, ExecutionContextDescription, HostState } from '../shared/wire'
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
	private activeBindings = new Map<string, { active: boolean; connectionId?: number; bindingGeneration?: number }>()
	private bindingOperations = new Map<string, Array<{ registration: { active: boolean; connectionId?: number; bindingGeneration?: number }; status: 'pending' | 'success' | 'failure' }>>()
	private bindingBases = new Map<string, { active: boolean; connectionId?: number; bindingGeneration?: number } | undefined>()
	private nextBindingGeneration = 1
	private consoleBacklog: ConsolePayload[] = []
	private contexts = new Map<number, ExecutionContextDescription>([[DEFAULT_CONTEXT.id, DEFAULT_CONTEXT]])
	private uniqueContexts = new Map<string, number>([[DEFAULT_CONTEXT.uniqueId, DEFAULT_CONTEXT.id]])
	private contextRevision = -1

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
			const selector = this.contextSelector(q)
			if (q.throwOnSideEffect && !isSideEffectFree(q.expression)) return sideEffectException()
			return this.rpc.call('evaluate', {
				...selector,
				expression: q.expression,
				objectGroup: q.objectGroup,
				generatePreview: q.generatePreview,
				returnByValue: q.returnByValue,
				awaitPromise: q.awaitPromise,
				paused: this.rpc.isPaused(),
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
			const selector = this.contextSelector(q, q.objectId === undefined)
			if (q.throwOnSideEffect && !isSideEffectFree(q.functionDeclaration)) return sideEffectException()
			const isPaused = this.rpc.isPaused()
			return this.rpc.call('callFunctionOn', {
				...selector,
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
			return this.rpc.call('compileScript', {
				...this.contextSelector(q),
				expression: q.expression,
				sourceURL: q.sourceURL,
				persistScript: q.persistScript,
			})
		})
		dispatcher.register('Runtime.runScript', (p) => {
			const q = p as unknown as RpcParams['runScript']
			return this.rpc.call('runScript', {
				...this.contextSelector(q, false),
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
			return this.rpc.call('globalLexicalScopeNames', this.contextSelector(q))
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

		dispatcher.register('Runtime.addBinding', (p, session) => {
			const name = requiredString(p, 'name')
			const { executionContextId, executionContextName } = p
			if (executionContextId !== undefined && executionContextName !== undefined) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'executionContextId and executionContextName are mutually exclusive')
			}
			if (executionContextId !== undefined && (typeof executionContextId !== 'number' || !Number.isInteger(executionContextId) || executionContextId <= 0)) {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'executionContextId' must be a positive integer")
			}
			if (executionContextName !== undefined && typeof executionContextName !== 'string') {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'executionContextName' must be a string")
			}
			const connectionId = session?.connectionId
			const bindingGeneration = connectionId === undefined ? undefined : this.nextBindingGeneration++
			return this.updateBinding(name, true, { connectionId, bindingGeneration }, () => this.rpc.call('addBinding', {
				name,
				...(executionContextId !== undefined ? { executionContextId } : {}),
				...(executionContextName !== undefined ? { executionContextName } : {}),
				...(connectionId !== undefined ? { connectionId } : {}),
				...(bindingGeneration !== undefined ? { bindingGeneration } : {}),
			}))
		})
		dispatcher.register('Runtime.removeBinding', (p, session) => {
			const name = requiredString(p, 'name')
			const previous = this.activeBindings.get(name)
			const connectionId = previous?.connectionId ?? session?.connectionId
			const bindingGeneration = previous?.bindingGeneration
			return this.updateBinding(name, false, { connectionId, bindingGeneration }, () => this.rpc.call('removeBinding', {
				name,
				...(connectionId !== undefined ? { connectionId } : {}),
				...(bindingGeneration !== undefined ? { bindingGeneration } : {}),
			}))
		})
	}

	private async updateBinding(
		name: string,
		active: boolean,
		identity: { connectionId?: number; bindingGeneration?: number },
		operation: () => Promise<unknown>,
	): Promise<unknown> {
		let operations = this.bindingOperations.get(name)
		if (!operations) {
			operations = []
			this.bindingOperations.set(name, operations)
			this.bindingBases.set(name, this.activeBindings.get(name))
		}
		const entry: {
			registration: { active: boolean; connectionId?: number; bindingGeneration?: number }
			status: 'pending' | 'success' | 'failure'
		} = { registration: { active, ...identity }, status: 'pending' }
		operations.push(entry)
		this.recomputeBinding(name)
		try {
			const result = await operation()
			entry.status = 'success'
			this.recomputeBinding(name)
			return result
		} catch (error) {
			entry.status = 'failure'
			this.recomputeBinding(name)
			throw error
		}
	}

	private recomputeBinding(name: string): void {
		const operations = this.bindingOperations.get(name)
		if (!operations) return
		let state = this.bindingBases.get(name)
		for (const operation of operations) {
			if (operation.status === 'failure') continue
			state = operation.registration.active ? { ...operation.registration } : undefined
		}
		if (state) this.activeBindings.set(name, state)
		else this.activeBindings.delete(name)
		if (operations.every(operation => operation.status !== 'pending')) {
			this.bindingOperations.delete(name)
			this.bindingBases.delete(name)
		}
	}

	onBindingCalled(name: string, payload: string, executionContextId?: number, connectionId?: number, bindingGeneration?: number): void {
		const registration = this.activeBindings.get(name)
		if (!registration?.active) return
		if (registration.connectionId !== undefined && connectionId !== registration.connectionId) return
		if (registration.bindingGeneration !== undefined && bindingGeneration !== registration.bindingGeneration) return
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
		this.activeBindings.clear()
		this.bindingOperations.clear()
		this.bindingBases.clear()
		// `enabled` is per-session state in V8: leaving it set would emit into a
		// dead sink and drop everything a reattaching frontend missed.
		this.enabled = false
		this.rpc.notify('releaseObjectGroup', { objectGroup: 'console' })
		this.rpc.notify('releaseObjectGroup', { objectGroup: 'runtime' })
	}

	setHostState(state: HostState | Pick<HostState, 'contexts' | 'contextRevision'>): boolean {
		if (state.contextRevision === undefined ? this.contextRevision >= 0 : state.contextRevision <= this.contextRevision) return false
		if (state.contextRevision !== undefined) this.contextRevision = state.contextRevision
		const host = state.contexts.find(context => context.id === DEFAULT_CONTEXT.id) ?? DEFAULT_CONTEXT
		const next = new Map<number, ExecutionContextDescription>([[host.id, host]])
		const nextUnique = new Map<string, number>([[host.uniqueId, host.id]])
		for (const context of state.contexts) {
			if (!Number.isInteger(context.id) || context.id <= 0 || !context.uniqueId) continue
			if (next.has(context.id) || nextUnique.has(context.uniqueId)) continue
			next.set(context.id, context)
			nextUnique.set(context.uniqueId, context.id)
		}
		const previousContexts = this.contexts
		this.contexts = next
		this.uniqueContexts = nextUnique
		for (const [id, previous] of previousContexts) {
			if (next.get(id)?.uniqueId === previous.uniqueId) continue
			this.consoleBacklog = this.consoleBacklog.filter(entry => entry.executionContextId !== id)
			this.clearConsoleEntries?.(id)
			if (this.enabled) this.event('Runtime.executionContextDestroyed', {
				executionContextId: id,
				executionContextUniqueId: previous.uniqueId,
			})
		}
		if (this.enabled) {
			for (const [id, current] of next) {
				if (previousContexts.get(id)?.uniqueId !== current.uniqueId) this.emitContextCreated(current)
			}
		}
		return true
	}

	private emitAllContexts(): void {
		for (const context of this.contexts.values()) this.emitContextCreated(context)
	}

	private emitContextCreated(context: ExecutionContextDescription): void {
		this.event('Runtime.executionContextCreated', { context })
	}

	private contextSelector(selector: ContextSelector & { executionContextId?: number }, useDefault = true): ContextSelector {
		const { contextId, executionContextId, uniqueContextId } = selector
		if (contextId !== undefined && executionContextId !== undefined && contextId !== executionContextId) {
			throw new CDPError(CdpErrorCode.InvalidParams, 'contextId and executionContextId identify different execution contexts')
		}
		const id = contextId === undefined ? executionContextId : contextId
		if (id !== undefined && (!Number.isInteger(id) || id <= 0)) {
			throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'contextId' must be a positive integer")
		}
		if (uniqueContextId !== undefined && typeof uniqueContextId !== 'string') {
			throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'uniqueContextId' must be a string")
		}
		if (id === undefined && uniqueContextId === undefined) {
			if (useDefault && this.contexts.get(DEFAULT_CONTEXT.id)?.auxData.isDefault === false) {
				for (const context of this.contexts.values()) {
					if (context.auxData.isDefault === true) return { contextId: context.id }
				}
			}
			return {}
		}
		if (id !== undefined && !this.contexts.has(id)) {
			throw new CDPError(CdpErrorCode.ServerError, 'Cannot find execution context with id ' + id)
		}
		const byUnique = uniqueContextId === undefined ? undefined : this.uniqueContexts.get(uniqueContextId)
		if (uniqueContextId !== undefined && byUnique === undefined) {
			throw new CDPError(CdpErrorCode.ServerError, 'Cannot find execution context with unique id ' + uniqueContextId)
		}
		if (id !== undefined && byUnique !== undefined && id !== byUnique) {
			throw new CDPError(CdpErrorCode.InvalidParams, 'contextId and uniqueContextId identify different execution contexts')
		}
		return { contextId: id, uniqueContextId }
	}
}
