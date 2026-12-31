/**
 * worker/dispatcher.ts — routes "Domain.method" CDP commands to handlers;
 * unknown methods answer CDP's "method not found".
 */

import {
	CDPError,
	CdpErrorCode,
	formatCdpError,
	type CdpErrorPayload,
} from '../shared/errors'

export { CDPError, CdpErrorCode, formatCdpError, type CdpErrorPayload } from '../shared/errors'

/** Decoded CDP command params: arbitrary JSON object, narrowed per-handler. */
export type CdpParams = Record<string, unknown>

/** A CDP command handler. Returns the command result (or a promise of it). */
export interface CDPSessionContext {
	isCurrent(): boolean
	/** Monotonic connection identity used by application domains. */
	readonly connectionId?: number
	/** Nested Target session id, when a command was sent through a session. */
	readonly sessionId?: string
}

export type CDPHandler = (params: CdpParams, session?: CDPSessionContext) => unknown | Promise<unknown>

/** Emits a CDP event (`{ method, params }`) toward the connected front-end. */
export type EmitEvent = (method: string, params: unknown) => void

export type ExternalDomainHandler = (
	command: string,
	params: CdpParams,
	session?: CDPSessionContext,
) => unknown | Promise<unknown>

export class CDPDispatcher {
	private handlers = new Map<string, CDPHandler>()
	private externalMethods = new Map<string, Map<string, CDPHandler | undefined>>()
	private domains = new Set<string>()

	register(method: string, handler: CDPHandler): void {
		this.handlers.set(method, handler)
		const separator = method.indexOf('.')
		if (separator > 0) this.domains.add(method.slice(0, separator))
	}

	registerNoop(...methods: string[]): void {
		for (const method of methods) this.register(method, () => ({}))
	}

	/** Register application-owned commands without allowing built-in overrides. */
	registerExternalDomain(name: string, commands: readonly string[], handler: ExternalDomainHandler): boolean {
		this.unregisterExternalDomain(name)
		const methods = new Map<string, CDPHandler | undefined>()
		for (const command of commands) {
			if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(command)) continue
			const method = name + '.' + command
			const existing = this.handlers.get(method)
			methods.set(method, existing)
			const external = (params: CdpParams, session?: CDPSessionContext) => handler(command, params, session)
			if (existing && shouldRunBuiltinPrelude(name, command)) {
				this.handlers.set(method, async (params, session) => {
					await existing(params, session)
					return await external(params, session)
				})
			} else {
				this.handlers.set(method, external)
			}
		}
		if (methods.size > 0) {
			this.externalMethods.set(name, methods)
			this.domains.add(name)
		}
		return methods.size > 0
	}

	unregisterExternalDomain(name: string): void {
		const methods = this.externalMethods.get(name)
		if (!methods) return
		for (const [method, original] of methods) {
			if (original) this.handlers.set(method, original)
			else this.handlers.delete(method)
		}
		this.externalMethods.delete(name)
		const prefix = name + '.'
		if (![...this.handlers.keys()].some((method) => method.startsWith(prefix))) this.domains.delete(name)
	}

	domainNames(): string[] {
		return [...this.domains]
	}

	/** Returns the handler result, or throws for unknown methods. */
	async dispatch(method: string, params: CdpParams, session?: CDPSessionContext): Promise<unknown> {
		const h = this.handlers.get(method)
		if (!h) throw new CDPError(CdpErrorCode.MethodNotFound, `Unknown CDP method: ${method}`)
		return await h(params, session)
	}
}

function shouldRunBuiltinPrelude(domain: string, command: string): boolean {
	return domain === 'Runtime' && (
		command === 'enable'
		|| command === 'disable'
		|| command === 'runIfWaitingForDebugger'
		|| command === 'discardConsoleEntries'
		|| command === 'releaseObject'
		|| command === 'releaseObjectGroup'
	)
}
