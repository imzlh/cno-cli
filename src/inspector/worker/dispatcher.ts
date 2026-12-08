/**
 * worker/dispatcher.ts — routes "Domain.method" CDP commands to handlers;
 * unknown methods answer CDP's "method not found".
 */

/** Decoded CDP command params: arbitrary JSON object, narrowed per-handler. */
export type CdpParams = Record<string, unknown>

/** A CDP command handler. Returns the command result (or a promise of it). */
export interface CDPSessionContext {
	isCurrent(): boolean
}

export type CDPHandler = (params: CdpParams, session?: CDPSessionContext) => unknown | Promise<unknown>

/** Emits a CDP event (`{ method, params }`) toward the connected front-end. */
export type EmitEvent = (method: string, params: unknown) => void

export class CDPError extends Error {
	constructor(readonly code: number, message: string, readonly data?: unknown) {
		super(message)
		this.name = 'CDPError'
	}
}

export const CdpErrorCode = {
	ParseError: -32700,
	InvalidRequest: -32600,
	MethodNotFound: -32601,
	InvalidParams: -32602,
	InternalError: -32603,
	/** CDP's "command cannot run in this state" code, outside the JSON-RPC range. */
	ServerError: -32000,
} as const

export interface CdpErrorPayload {
	code: number
	message: string
	data?: unknown
}

export function formatCdpError(err: unknown): CdpErrorPayload {
	if (err instanceof CDPError) {
		const out: CdpErrorPayload = { code: err.code, message: err.message }
		if (err.data !== undefined) out.data = err.data
		return out
	}
	const message = err instanceof Error ? err.message : String(err)
	return { code: CdpErrorCode.InternalError, message }
}

export class CDPDispatcher {
	private handlers = new Map<string, CDPHandler>()

	register(method: string, handler: CDPHandler): void {
		this.handlers.set(method, handler)
	}

	registerNoop(...methods: string[]): void {
		for (const method of methods) this.register(method, () => ({}))
	}

	/** Returns the handler result, or throws for unknown methods. */
	async dispatch(method: string, params: CdpParams, session?: CDPSessionContext): Promise<unknown> {
		const h = this.handlers.get(method)
		if (!h) throw new CDPError(CdpErrorCode.MethodNotFound, `Unknown CDP method: ${method}`)
		return await h(params, session)
	}
}
