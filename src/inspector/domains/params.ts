import { CDPError, CdpErrorCode, type CdpParams } from '../worker/dispatcher'

export function optionalString(params: CdpParams, key: string): string | undefined {
	const value = params[key]
	return typeof value === 'string' ? value : undefined
}

export function requiredString(params: CdpParams, key: string): string {
	const value = optionalString(params, key)
	if (value === undefined) throw new CDPError(CdpErrorCode.InvalidParams, `CDP param '${key}' is required`)
	return value
}
