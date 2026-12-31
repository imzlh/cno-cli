/**
 * worker/connection.ts — binds one DevTools WebSocket to the CDP dispatcher.
 * A stale close must not detach a socket that replaced it.
 */

import { isRecord, parseCDPMessage, type CDPMessage } from '../shared/cdp'
import { CdpErrorCode, formatCdpError, type EmitEvent, type CDPDispatcher, type CdpParams, type CDPSessionContext } from './dispatcher'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import type { ConsoleDomain } from '../domains/console'
import type { DebuggerDomain } from '../domains/debugger'
import type { FetchDomain } from '../domains/fetch'
import type { NetworkDomain } from '../domains/network'
import type { RuntimeDomain } from '../domains/runtime'
import type { DomainEvent } from '../shared/wire'

const engine = import.meta.use('engine');

type CdpSink = (msg: CDPMessage) => void

/** Routes domain events to the currently-attached DevTools socket, if any. */
export class CdpChannel {
	private sink: CdpSink | null = null
	private socket: WebSocket | null = null
	private session: object | null = null
	private currentConnectionId = 0
	private nextConnectionId = 1

	setSink(sink: CdpSink): void {
		this.sink = sink
	}
	/** Install `ws` as the owner and return its session plus any displaced socket. */
	takeSocket(ws: WebSocket): { superseded: WebSocket | null; supersededConnectionId: number; context: CDPSessionContext } {
		const previous = this.socket === ws ? null : this.socket
		const previousConnectionId = this.currentConnectionId
		const session = {}
		const connectionId = this.nextConnectionId++
		this.session = session
		this.socket = ws
		this.currentConnectionId = connectionId
		// Clear the old sink before the displaced session is released. Domain
		// teardown may emit events, which must never reach the replacement.
		this.sink = null
		return {
			superseded: previous,
			supersededConnectionId: previousConnectionId,
			context: { isCurrent: () => this.session === session, connectionId },
		}
	}
	detach(ws: WebSocket, sink: CdpSink): void {
		if (this.socket !== ws || this.sink !== sink) return
		this.session = null
		this.sink = null
		this.socket = null
		this.currentConnectionId = 0
	}
	isActive(sink: CdpSink): boolean {
		return this.sink === sink
	}
	/** Stable, bound emitter handed to every domain. */
	readonly emit: EmitEvent = (method: string, params: unknown): void => {
		this.sink?.({ method, params: isRecord(params) ? params : {} })
	}

	emitForConnection(connectionId: number, method: string, params: unknown, sessionId?: string): void {
		if (connectionId <= 0 || connectionId !== this.currentConnectionId || !this.sink) return
		this.sink({
			method,
			params: isRecord(params) ? params : {},
			sessionId,
		})
	}

	emitDomainEvent(connectionId: number, domainName: string, event: DomainEvent): void {
		const method = event.method.startsWith(domainName + '.')
			? event.method
			: domainName + '.' + event.method
		this.emitForConnection(connectionId, method, event.params, event.sessionId)
	}
}

export interface ConnectionDeps {
	channel: CdpChannel
	dispatcher: CDPDispatcher
	rpc: WorkerEndpoint
	debuggerDomain: DebuggerDomain
	runtimeDomain: RuntimeDomain
	consoleDomain: ConsoleDomain
	networkDomain: NetworkDomain
	fetchDomain: FetchDomain
}

export function handleDevToolsConnection(ws: WebSocket, deps: ConnectionDeps): void {
	const { channel, dispatcher, rpc, debuggerDomain, runtimeDomain, consoleDomain, networkDomain, fetchDomain } = deps

	/**
	 * Return every domain to its detached state; `enabled` and pause state are
	 * per-session and must not survive the client that created them.
	 */
	const releaseSession = (connectionId = context.connectionId): void => {
		debuggerDomain.setConnected(false)
		runtimeDomain.setConnected(false)
		consoleDomain.setConnected(false)
		networkDomain.setConnected(false)
		fetchDomain.setConnected(false)
		rpc.notify('setConnected', { connected: false, connectionId })
	}

	// Only one client can own the domains; drop the previous socket instead of
	// leaving it half-attached (its commands would be silently ignored forever).
	const { superseded, supersededConnectionId, context } = channel.takeSocket(ws)
	const thisSend: CdpSink = (msg) => {
		if (context.isCurrent() && channel.isActive(thisSend)) ws.send(JSON.stringify(msg))
	}
	if (superseded) {
		releaseSession(supersededConnectionId)
		try { superseded.close() } catch { /* already gone */ }
	}
	channel.setSink(thisSend)

	debuggerDomain.setConnected(true)
	runtimeDomain.setConnected(true)
	rpc.notify('setConnected', { connected: true, connectionId: context.connectionId })

	ws.onmessage = (ev): void => {
		if (!channel.isActive(thisSend)) return
		const raw = typeof ev.data === 'string' ? ev.data : engine.decodeString(ev.data)
		let message: CDPMessage | null
		try {
			message = parseCDPMessage(raw)
		} catch {
			thisSend({ id: null, error: { code: CdpErrorCode.ParseError, message: 'Invalid JSON' } })
			return
		}
		if (!message) {
			thisSend({ id: null, error: { code: CdpErrorCode.InvalidRequest, message: 'CDP message must be a JSON object' } })
			return
		}
		const { id, method, params, sessionId } = message
		// Never drop a command silently; replies legitimately carry no id.
		if (id == null) {
			if ('result' in message || 'error' in message) return
			thisSend({ id: null, error: { code: CdpErrorCode.InvalidRequest, message: "Message must have integer 'id' property" } })
			return
		}
		if (!method) {
			thisSend({ id, error: { code: CdpErrorCode.InvalidRequest, message: 'CDP command method is required' }, sessionId })
			return
		}
		if (params != null && !isRecord(params)) {
			thisSend({
				id,
				error: { code: CdpErrorCode.InvalidParams, message: 'CDP params must be an object' },
				sessionId,
			})
			return
		}
		const normalizedParams: CdpParams = isRecord(params) ? params : {}
		const commandContext: CDPSessionContext = sessionId
			? { ...context, sessionId }
			: context
		dispatcher
			.dispatch(method, normalizedParams, commandContext)
			.then((result) => {
				thisSend({ id, result: result ?? {}, sessionId })
			})
			.catch((err: unknown) => {
				thisSend({ id, error: formatCdpError(err), sessionId })
			})
	}

	const detach = (): void => {
		// Ignore a close from a socket that has already been superseded; the
		// incoming connection released the session on its behalf.
		if (!channel.isActive(thisSend)) return
		channel.detach(ws, thisSend)
		releaseSession()
	}

	ws.onclose = detach
	// A transport error may never produce a clean close; treat it as a detach so
	// paused execution and intercepted requests are never stranded.
	ws.onerror = detach
}
