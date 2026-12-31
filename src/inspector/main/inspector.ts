/** Main-thread inspector composition root: wires endpoint, evaluator and hooks. */

import { log } from '../../../cts/src/utils/log'
import { errMsg } from '../../../cts/src/utils/misc'
import { CDPError, CdpErrorCode } from '../shared/errors'
import type { ContextSelector } from '../shared/rpc-contract'
import { type DebugChannelMain, native } from '../shared/native'
import { WorkerEvent, type ConsolePayload, type DomainEvent, type ExecutionContextDescription, type HostState } from '../shared/wire'
import type {
	InspectorContextHandle,
	InspectorContextOptions,
	InspectorDomainHandle,
	InspectorHandler,
	InspectorSession,
	InspectorTarget,
} from '../bridge'
import { MainEndpoint } from '../transport/main-endpoint'
import { Evaluator } from './evaluator'
import { Hooks } from './hooks'
import { PauseController } from './pause-controller'
import { Serializer } from './remote-object'
import { createRpcHandlers } from './rpc-handlers'
import { InspectorContextRegistry, type InspectorContextRecord } from './context-registry'
import { primitiveRemoteObject, type RemoteObject } from '../shared/cdp'

const evbus = import.meta.use('evbus')
const worker = import.meta.use('worker')
const console = import.meta.use('console')
const timers = import.meta.use('timers')

type InspectorState = 'idle' | 'attaching' | 'active' | 'stopping'

/**
 * Loopback-only check. Discovery is unauthenticated, so a non-loopback bind lets
 * anyone reaching the port read the token and execute arbitrary code.
 */
export function isLoopbackHost(host: string): boolean {
	const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
	if (h === '' || h === 'localhost') return true
	if (h === '::1') return true
	// IPv4-mapped loopback, e.g. ::ffff:127.0.0.1
	if (h.startsWith('::ffff:')) return isLoopbackHost(h.slice(7))
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)
}

export interface InspectorOptions {
	port: number
	host?: string
	entryFile: string
	breakOnStart?: boolean
	waitForClient?: boolean
}

interface DomainRecord {
	id: number
	name: string
	commands: Record<string, InspectorHandler>
	onDetach?: () => void
	disposed: boolean
}

const DEFAULT_CONTEXT: ExecutionContextDescription = {
	id: 1,
	uniqueId: '1',
	origin: '',
	name: 'cno',
	auxData: { isDefault: true },
}

export class Inspector {
	private readonly port: number
	private readonly host: string
	private readonly entryFile: string
	private readonly breakOnStart: boolean
	private readonly waitForClient: boolean

	private dc: DebugChannelMain | null = null
	private worker: CModuleWorker.Worker | null = null
	private serializer: Serializer | null = null
	private hooks: Hooks | null = null
	private endpoint: MainEndpoint | null = null
	private evaluator: Evaluator | null = null
	private contextRevision = 0
	private unsubscribeScripts?: CModuleEvBus.Unsubscribe
	private readonly contextRegistry = new InspectorContextRegistry(id => {
		this.evaluator?.disposeContext(id)
		this.hooks?.disposeContext(id)
		this.contextConsoleBacklog.delete(id)
	}, (previousId, id) => this.hooks?.replaceContext(previousId, id))
	private readonly domains = new Map<number, DomainRecord>()
	private nextDomainId = 1
	private target: InspectorTarget | null = null
	private connectionId = 0
	private nextConnectionId = 1
	private readonly contextConsoleBacklog = new Map<number, ConsolePayload[]>()
	private clearingContexts = false
	private contextCleanup: Promise<void> | null = null

	/** Live DevTools connection state — read by the pause controller. */
	private connected = false

	/** ws:// URL of the worker's DevTools endpoint; populated during attach(). */
	inspectorUrl = ''

	private readyReject: ((e: Error) => void) | null = null
	private connectedWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>()
	private runtimeReady = false
	private runtimeReadyWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>()
	private state: InspectorState = 'idle'
	private generation = 0
	private stopPromise: Promise<void> | null = null
	private stopResolve: (() => void) | null = null
	private everConnected = false
	private disconnectError: Error | null = null

	scriptInitHook?: Hooks['scriptInitHook']

	constructor(opts: InspectorOptions) {
		this.port = opts.port
		this.host = opts.host ?? '127.0.0.1'
		this.entryFile = opts.entryFile
		this.breakOnStart = opts.breakOnStart ?? false
		this.waitForClient = opts.waitForClient ?? false
	}

	/** Register an application owned JS realm for Runtime executionContext APIs. */
	registerContext(options: InspectorContextOptions): InspectorContextHandle {
		if (this.contextCleanup || this.state === 'stopping') throw new Error('Inspector is stopping')
		if (!options || typeof options.name !== 'string' || typeof options.evaluate !== 'function') {
			throw new TypeError('Inspector context requires a name and evaluate callback')
		}
		const record = this.contextRegistry.register({
			name: options.name,
			nativeContextId: options.nativeContextId,
			origin: options.origin ?? '',
			auxData: options.auxData ?? {},
			evaluate: options.evaluate,
			getScriptSource: options.getScriptSource,
			compile: options.compile,
			globalLexicalScopeNames: options.globalLexicalScopeNames,
			remoteObject: options.remoteObject,
			resolveObject: options.resolveObject,
			getProperties: options.getProperties,
			queryObjects: options.queryObjects,
			callFunctionOn: options.callFunctionOn,
			awaitPromise: options.awaitPromise,
			releaseObject: options.releaseObject,
			releaseObjectGroup: options.releaseObjectGroup,
		}, options.uniqueId)
		const handle: InspectorContextHandle = {
			get id() { return record.id },
			get uniqueId() { return record.uniqueId },
			matches: (selector) => this.contextRegistry.matches(record, selector),
			console: (method, ...args) => this.emitContextConsole(record, method, args),
			remoteObject: (value, objectGroup) => this.serializeContextValue(record, value, objectGroup),
			resolveObject: (objectId) => this.resolveContextObject(record, objectId),
			dispose: () => {
				record.dispose()
				this.emitHostState()
			},
		}
		this.emitHostState()
		return handle
	}

	/** Register a host supplied CDP domain. Handlers execute on the main thread. */
	registerDomain(name: string, commands: Record<string, InspectorHandler>, onDetach?: () => void): InspectorDomainHandle {
		if (this.contextCleanup || this.state === 'stopping') throw new Error('Inspector is stopping')
		if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
			throw new TypeError('Inspector domain name must be an identifier')
		}
		if ([...this.domains.values()].some((domain) => domain.name === name && !domain.disposed)) {
			throw new Error('Inspector domain is already registered: ' + name)
		}
		for (const command of Object.keys(commands)) {
			if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(command) || typeof commands[command] !== 'function') {
				throw new TypeError('Inspector domain command is invalid: ' + command)
			}
		}
		const record: DomainRecord = { id: this.nextDomainId++, name, commands: { ...commands }, onDetach, disposed: false }
		this.domains.set(record.id, record)
		this.emitHostState()
		return {
			emit: (event, params, sessionId) => this.emitDomainEvent(record, event, params, sessionId),
			dispose: () => {
				if (record.disposed) return
				record.disposed = true
					try { record.onDetach?.() } catch { /* application cleanup is isolated */ }
				this.domains.delete(record.id)
				this.emitHostState()
			},
		}
	}

	setTarget(target: InspectorTarget | null): void {
		this.target = target ? { ...target } : null
		this.emitHostState()
	}

	getTarget(): InspectorTarget | null {
		return this.target ? { ...this.target } : null
	}

	getExecutionContexts(): ExecutionContextDescription[] {
		const defaultContext = this.target?.type === 'page'
			? { ...DEFAULT_CONTEXT, auxData: { isDefault: false } }
			: DEFAULT_CONTEXT
		if (!this.contextCleanup && this.state !== 'stopping') this.contextRegistry.reconcile()
		return [defaultContext, ...this.contextRegistry.list()]
	}

	selectContext(selector: ContextSelector = {}): InspectorContextRecord | null {
		return this.contextRegistry.select(selector)
	}

	getDomains(): Array<{ name: string; id: number; commands: string[] }> {
		return [...this.domains.values()]
			.filter((domain) => !domain.disposed)
			.map((domain) => ({ name: domain.name, id: domain.id, commands: Object.keys(domain.commands) }))
	}

	dispatchDomainCommand(
		domainId: number,
		method: string,
		params: Record<string, unknown>,
		connectionId: number,
		sessionId?: string,
	): unknown {
		const domain = this.domains.get(domainId)
		if (!domain || domain.disposed) throw new CDPError(CdpErrorCode.MethodNotFound, 'Unknown inspector domain: ' + domainId)
		if (!this.connected || connectionId !== this.connectionId) {
			throw new CDPError(CdpErrorCode.ServerError, 'Inspector session is no longer current')
		}
		const handler = Object.prototype.hasOwnProperty.call(domain.commands, method) ? domain.commands[method] : undefined
		if (typeof handler !== 'function') throw new CDPError(CdpErrorCode.MethodNotFound, 'Unknown CDP method: ' + domain.name + '.' + method)
		const session: InspectorSession = {
			sessionId,
			isCurrent: () => this.connectionId === connectionId && this.connected,
			emit: (event, eventParams) => this.emitDomainEvent(domain, event, eventParams, sessionId, connectionId),
		}
		const result = handler(params, session)
		if (result && typeof Reflect.get(result, 'then') === 'function') {
			return Promise.resolve(result).then(value => value ?? {})
		}
		return result ?? {}
	}

	private contextSnapshot() {
		const contexts = this.getExecutionContexts()
		this.hooks?.reconcileBindings()
		const scripts = this.hooks?.drainScripts(this.contextRegistry)
		return { contexts, contextRevision: ++this.contextRevision, scripts: scripts?.length ? scripts : undefined }
	}

	private hostState(): HostState {
		return {
			target: this.getTarget(),
			...this.contextSnapshot(),
			domains: this.getDomains(),
		}
	}

	private emitHostState(): void {
		if (!this.endpoint) return
		try { this.endpoint.emit(WorkerEvent.HostState, this.hostState()) } catch { /* worker may be stopping */ }
	}

	private emitContextConsole(record: InspectorContextRecord, method: string, values: unknown[]): void {
		if (!this.contextRegistry.isLive(record)) return
		const args = values.map((value) => this.serializeContextValue(record, value, 'console'))
		const payload: ConsolePayload = {
			executionContextId: record.id,
			method,
			args,
			timestamp: Date.now(),
		}
		if (!this.endpoint) {
			const backlog = this.contextConsoleBacklog.get(record.id) ?? []
			backlog.push(payload)
			if (backlog.length > 300) backlog.shift()
			this.contextConsoleBacklog.set(record.id, backlog)
			return
		}
		try { this.endpoint.emit(WorkerEvent.Console, payload) } catch { /* worker may be stopping */ }
	}

	private flushContextConsole(): void {
		if (!this.endpoint) return
		for (const backlog of this.contextConsoleBacklog.values()) {
			for (const payload of backlog) {
				try { this.endpoint.emit(WorkerEvent.Console, payload) } catch { return }
			}
		}
		this.contextConsoleBacklog.clear()
	}

	private serializeContextValue(record: InspectorContextRecord, value: unknown, objectGroup = 'runtime'): RemoteObject {
		this.contextRegistry.assertLive(record)
		const custom = record.remoteObject?.(value, objectGroup)
		if (custom) return this.contextRegistry.trackObject(record, custom, objectGroup)
		return primitiveRemoteObject(value) ?? { type: 'object', description: String(value) }
	}

	private resolveContextObject(record: InspectorContextRecord, objectId: string): unknown {
		if (this.contextRegistry.contextForObject(objectId) !== record) return undefined
		const value = record.resolveObject?.(objectId)
		return this.contextRegistry.isLive(record) ? value : undefined
	}

	private emitDomainEvent(
		record: DomainRecord,
		event: string,
		params: Record<string, unknown> | undefined,
		sessionId?: string,
		connectionId = this.connectionId,
	): boolean {
		if (record.disposed || !this.endpoint || !this.connected || connectionId === 0 || connectionId !== this.connectionId) return false
		const payload: DomainEvent = {
			connectionId,
			sessionId,
			domainId: record.id,
			method: event,
			params: params ?? {},
		}
		try { return this.endpoint.emit(WorkerEvent.DomainEvent, payload) }
		catch { return false }
	}

	async attach(): Promise<void> {
		if (this.contextCleanup) throw new Error('Inspector is stopping')
		const state = this.state
		if (state !== 'idle') throw new Error(`Inspector is already ${state}`)
		const generation = this.generation + 1
		this.generation = generation
		this.state = 'attaching'
		this.everConnected = false
		this.disconnectError = null
		this.stopPromise = new Promise<void>((resolve) => { this.stopResolve = resolve })
		let debugWorker: CModuleWorker.Worker | null = null
		const isCurrent = (): boolean => this.isCurrentSession(generation, debugWorker)
		let readyResolve!: (value: { wsUrl: string }) => void
		let readyReject!: (error: Error) => void
		try {
			// Independent debug channel (own rings + semaphores; never touches uv).
			const pair = native.createDebugChannel()
			this.dc = pair.dc
			// Create the readiness waiter before spawning the worker.
			let timeout: ReturnType<typeof timers.setTimeout> | null = null
			const ready = new Promise<{ wsUrl: string }>((resolve, reject) => {
				readyResolve = (value) => {
					if (timeout !== null) timers.clearTimeout(timeout)
					resolve(value)
				}
				readyReject = (error) => {
					if (timeout !== null) timers.clearTimeout(timeout)
					reject(error)
				}
				this.readyReject = readyReject
				timeout = timers.setTimeout(
					() => readyReject(new Error('inspector attach timed out waiting for worker ready')),
					30_000,
				)
			})
			// Construction can fail before `ready` is awaited; keep that rejection observed.
			void ready.catch(() => {})

			debugWorker = new worker.Worker({
				__cno_debug_worker: true,
				port: this.port,
				host: this.host,
				channelHandle: pair.handle,
				entryFile: this.entryFile,
			})
			this.worker = debugWorker

			const endpoint = new MainEndpoint(debugWorker.messagePipe, pair.dc, {
				onMessageError: (error) => {
					if (!isCurrent()) return
					void this.beginStop(generation, debugWorker, new Error(`inspector worker pipe failed: ${errMsg(error)}`))
				},
				onClose: () => {
					if (isCurrent()) this.handleWorkerClosed(generation, debugWorker!)
				},
			})
			this.endpoint = endpoint
			const serializer = new Serializer()
			const evaluator = new Evaluator(serializer, this.contextRegistry)
			const hooks = new Hooks(endpoint, serializer, this.contextRegistry, () => this.emitHostState())
			const pause = new PauseController(
				endpoint,
				serializer,
				() => this.connected,
				(file, executionContextId) => hooks.frameLocationFor(file, executionContextId),
				this.contextRegistry,
				() => this.contextSnapshot(),
			)
			this.evaluator = evaluator
			this.serializer = serializer
			this.hooks = hooks

			endpoint.registerMany({
				ready: (q) => {
					if (!isCurrent()) return {}
					readyResolve({ wsUrl: q.wsUrl ?? `ws://127.0.0.1:${this.port}/ws/unknown` })
					if (this.readyReject === readyReject) this.readyReject = null
					return {}
				},
				setConnected: ({ connected, connectionId }) => {
					if (!isCurrent()) return {}
					if (!connected && connectionId !== undefined && connectionId !== this.connectionId) return {}
					const wasConnected = this.connected
					if (connected) {
						this.connectionId = connectionId ?? this.nextConnectionId++
					} else if (connectionId === undefined || connectionId === this.connectionId) {
						this.connectionId = 0
					}
					this.connected = connected
					if (connected) {
						this.emitHostState()
						this.everConnected = true
						this.disconnectError = null
						for (const waiter of this.connectedWaiters) waiter.resolve()
						this.connectedWaiters.clear()
					}
					if (!connected) {
						if (wasConnected) {
							for (const domain of this.domains.values()) {
								try { domain.onDetach?.() } catch { /* application cleanup is isolated */ }
							}
						}
						this.runtimeReady = false
						const error = new Error('DevTools client disconnected before the debugger became ready')
						if (this.everConnected) this.disconnectError = error
						for (const waiter of this.runtimeReadyWaiters) waiter.reject(error)
						this.runtimeReadyWaiters.clear()
						hooks.releasePendingIntercepts()
						hooks.clearBindings(connectionId)
					}
					return {}
				},
				domainCommand: (q) => this.dispatchDomainCommand(
					q.domainId,
					q.method,
					q.params,
					q.connectionId,
					q.sessionId,
				),
				runtimeReady: () => {
					if (!isCurrent()) return {}
					this.runtimeReady = true
					for (const waiter of this.runtimeReadyWaiters) waiter.resolve()
					this.runtimeReadyWaiters.clear()
					return {}
				},
				workerError: (error) => {
					if (!isCurrent()) return {}
					const phase = error.phase ? ` during ${error.phase}` : ''
					log.error('inspector', () => `debug worker crashed${phase}: ${errMsg(error)}`)
					const workerError = new Error(`inspector worker failed${phase}: ${error.message}`)
					void this.beginStop(generation, debugWorker, workerError)
					return {}
				},
				...createRpcHandlers(serializer, evaluator, hooks, pause, this.contextRegistry),
			})
			this.emitHostState()
			this.inspectorUrl = (await ready).wsUrl
			if (!isCurrent()) throw new Error('Inspector stopped while waiting for worker ready')
			this.emitHostState()
			this.flushContextConsole()
			console.info(`Debugger listening on ${this.inspectorUrl}`)
			console.info(`Visit chrome://inspect to connect to the debugger.`)
			if (!isLoopbackHost(this.host)) {
				// Discovery (/json/version) is unauthenticated by protocol necessity, so it
				// hands the ws token to anyone who can reach the port, and the ws session is
				// arbitrary code execution. On a non-loopback bind that is the whole network.
				console.warn(
					`Warning: inspector bound to ${this.host}:${this.port}, which is not loopback. `
					+ `Anyone able to reach it can read the debugger token from /json/version and run `
					+ `arbitrary code in this process. Bind 127.0.0.1 and use an SSH tunnel instead.`,
				)
			}

			// Hooks must be live before the entry module is loaded.
			hooks.installAll()
			this.scriptInitHook = hooks.scriptInitHook
			this.unsubscribeScripts = evbus.on('cno.inspector', 'scriptsChanged', () => this.emitHostState())

			// onBreak runs at the next safepoint; the worker triggers it via dc.interrupt().
			native.start(
				(reason, file, func, line, column, thrown, contextId, stackDepth) =>
					pause.onBreak(reason, file ?? '', func ?? '', line, column, thrown, contextId, stackDepth),
			)

			if (this.breakOnStart || this.waitForClient) {
				console.warn('Waiting for DevTools client...')
				await this.waitForConnection(30_000)
				if (this.breakOnStart) {
					try {
						native.addBreakpoint(this.entryFile, 1)
					} catch {
						/* entry not yet known to the debugger */
					}
				}
				if (this.waitForClient) {
					await this.waitForDebugger()
				}
			}
			if (!isCurrent()) throw new Error('Inspector stopped while attaching')
			this.state = 'active'
		} catch (error) {
			const failure = error instanceof Error ? error : new Error(String(error))
			this.beginStop(generation, debugWorker, failure)
			throw error
		}
	}

	waitForConnection(timeoutMs?: number): Promise<void> {
		if (this.contextCleanup) return Promise.reject(new Error('Inspector is stopping'))
		if (this.connected) return Promise.resolve()
		if (this.state === 'stopping') return Promise.reject(new Error('Inspector is stopping'))
		return new Promise<void>((resolve, reject) => {
			let timeout: ReturnType<typeof timers.setTimeout> | null = null
			const waiter = {
				resolve: (): void => {
					if (timeout != null) timers.clearTimeout(timeout)
					this.connectedWaiters.delete(waiter)
					resolve()
				},
				reject: (error: Error): void => {
					if (timeout != null) timers.clearTimeout(timeout)
					this.connectedWaiters.delete(waiter)
					reject(error)
				},
			}
			this.connectedWaiters.add(waiter)
			if (timeoutMs && timeoutMs > 0) {
				timeout = timers.setTimeout(() => {
					waiter.reject(new Error('timed out waiting for DevTools client'))
				}, timeoutMs)
			}
		})
	}

	waitForDebugger(): Promise<void> {
		if (this.contextCleanup) return Promise.reject(new Error('Inspector is stopping'))
		if (this.runtimeReady) return Promise.resolve()
		if (this.state === 'stopping') return Promise.reject(new Error('Inspector is stopping'))
		if (!this.connected && this.disconnectError) return Promise.reject(this.disconnectError)
		return new Promise<void>((resolve, reject) => {
			this.runtimeReadyWaiters.add({ resolve, reject })
		})
	}

	/** Let a completed entry exit while leaving inspection live for other handles. */
	allowProcessExit(): void {
		this.worker?.messagePipe.unref()
	}

	async detach(): Promise<void> {
		if (this.clearingContexts) return
		const state = this.state
		if (state === 'idle') {
			this.disposeContextRegistrations()
			this.rejectWaiters(new Error('Inspector stopped before the requested state was reached'))
			await this.contextCleanup
			return
		}
		const promise = this.beginStop(this.generation, this.worker, new Error('Inspector detached'))
		if (promise) await promise
		await this.contextCleanup
	}

	/**
	 * Synchronous force-stop for the Ctrl-C/TTY shutdown path.
	 */
	forceStop(): void {
		if (this.clearingContexts) return
		const state = this.state
		if (state === 'idle') {
			this.disposeContextRegistrations()
			this.rejectWaiters(new Error('Inspector stopped before the requested state was reached'))
			return
		}
		const generation = this.generation
		const debugWorker = this.worker
		this.beginStop(generation, debugWorker, new Error('Inspector force-stopped'))
		// This path is explicitly synchronous (Ctrl-C/TTY shutdown). It may join
		// a worker that ignores stop(), unlike the normal asynchronous detach path.
		if (debugWorker && this.state === 'stopping') this.completeStop(generation, debugWorker)
	}

	private stopInfrastructure(): void {
		this.unsubscribeScripts?.()
		this.unsubscribeScripts = undefined
		try {
			native.stop()
		} catch {
			/* runtime may already be shutting down */
		}
		try { this.dc?.stop() } catch { /* runtime may already be shutting down */ }
		this.serializer?.releaseGroup('backtrace')
		this.disposeContextRegistrations()
		try {
			this.hooks?.teardown()
		} catch (error) {
			// Cleanup failures must not strand lifecycle waiters or skip worker.stop().
			try { console.error('Inspector hook cleanup failed:', error) } catch { /* diagnostics are best effort */ }
		}
	}

	private disposeContextRegistrations(): void {
		if (this.clearingContexts) return
		this.contextCleanup ??= Promise.resolve().then(() => this.contextRegistry.waitForCleanup())
			.finally(() => { this.contextCleanup = null })
		this.clearingContexts = true
		try {
			this.contextRegistry.disposeAll()
		} catch (error) {
			try { console.error('Inspector context cleanup failed:', error) } catch {}
		} finally {
			this.contextConsoleBacklog.clear()
			this.clearingContexts = false
		}
	}

	private rejectWaiters(error: Error): void {
		const rejectReady = this.readyReject
		this.readyReject = null
		rejectReady?.(error)
		for (const waiter of this.connectedWaiters) waiter.reject(error)
		this.connectedWaiters.clear()
		for (const waiter of this.runtimeReadyWaiters) waiter.reject(error)
		this.runtimeReadyWaiters.clear()
	}

	private isCurrentSession(generation: number, debugWorker: CModuleWorker.Worker | null): boolean {
		const state = this.state
		return this.generation === generation
			&& this.worker === debugWorker
			&& (state !== 'idle' || debugWorker !== null)
	}

	private beginStop(
		generation: number,
		debugWorker: CModuleWorker.Worker | null,
		error: Error,
	): Promise<void> | null {
		if (!this.isCurrentSession(generation, debugWorker)) {
			return this.state === 'stopping' ? this.stopPromise : null
		}
		if (this.state !== 'stopping') {
			this.state = 'stopping'
			this.stopInfrastructure()
			this.rejectWaiters(error)
			if (this.connected) {
				for (const domain of this.domains.values()) {
					try { domain.onDetach?.() } catch { /* application cleanup is isolated */ }
				}
			}
			this.connected = false
			this.connectionId = 0
			this.runtimeReady = false
			this.inspectorUrl = ''
			this.scriptInitHook = undefined
		}
		if (!debugWorker) {
			this.reset(generation, null)
			return null
		}
		// stop() only signals the worker. The current session's close callback
		// performs the synchronous join after the peer has reached EOF.
		try { debugWorker.stop() } catch { /* already gone */ }
		try { debugWorker.messagePipe.unref() } catch { /* already closed */ }
		return this.stopPromise
	}

	private handleWorkerClosed(
		generation: number,
		debugWorker: CModuleWorker.Worker,
	): void {
		if (!this.isCurrentSession(generation, debugWorker)) return
		if (this.state !== 'stopping') {
			this.beginStop(generation, debugWorker, new Error('inspector worker stopped unexpectedly'))
		}
		this.completeStop(generation, debugWorker)
	}

	private completeStop(
		generation: number,
		debugWorker: CModuleWorker.Worker | null,
	): void {
		if (!this.isCurrentSession(generation, debugWorker)) return
		if (debugWorker) {
			try { debugWorker.messagePipe.onclose = undefined } catch { /* already closed */ }
			try { debugWorker.messagePipe.onmessage = undefined } catch { /* already closed */ }
			try { debugWorker.messagePipe.onmessageerror = undefined } catch { /* already closed */ }
			// EOF or an explicit force-stop makes this the only remaining join site.
			try { debugWorker.terminate() } catch { /* already reaped */ }
		}
		this.reset(generation, debugWorker)
	}

	private reset(generation: number, debugWorker: CModuleWorker.Worker | null): void {
		if (generation !== this.generation || (debugWorker !== null && this.worker !== debugWorker)) return
		this.worker = null
		this.endpoint = null
		this.dc = null
		this.serializer = null
		this.evaluator = null
		this.hooks = null
		const terminationError = new Error('Inspector stopped before the requested state was reached')
		this.rejectWaiters(terminationError)
		this.connected = false
		this.connectionId = 0
		this.runtimeReady = false
		this.state = 'idle'
		this.disconnectError = null
		this.everConnected = false
		this.inspectorUrl = ''
		this.scriptInitHook = undefined
		const resolveStop = this.stopResolve
		this.stopResolve = null
		this.stopPromise = null
		resolveStop?.()
	}
}
