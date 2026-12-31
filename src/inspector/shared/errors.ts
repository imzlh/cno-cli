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
