/** Fetch CDP domain (worker): request interception via Fetch.requestPaused. */

import type { CDPDispatcher, EmitEvent } from '../worker/dispatcher'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import { requiredString } from './params'
import type { FetchInterceptPayload } from '../shared/wire'
import type { InterceptResult } from '../../../cno/src/utils/network-hooks'
import { isRecord } from '../shared/cdp'
import type {
	FetchContinueRequestParams,
	FetchFulfillRequestParams,
	FetchFailRequestParams,
	FetchContinueResponseParams,
} from '../shared/cdp'

const nativeCrypto = import.meta.use('crypto');

interface Pattern {
	matchUrl: (url: string) => boolean
	resourceType?: string
}

/**
 * Compile a CDP `Fetch.RequestPattern.urlPattern` into a matcher. Linear scan,
 * NOT a regex: '*' as '.*' backtracks catastrophically. '*' is zero or more of
 * any character (spanning '/'), '?' exactly one, the rest literal.
 */
export function compileUrlPattern(pattern: string): (url: string) => boolean {
	if (pattern.length > 256) throw new TypeError('pattern too long')
	const segments = pattern.replace(/\*+/g, '*').split('*')
	const exact = segments.length === 1
	const minLength = exact ? 0 : segments.reduce((total, segment) => total + segment.length, 0)
	if (segments.length === 2 && segments[0] === '' && segments[1] === '') return () => true
	return (url) => {
		if (exact ? url.length !== segments[0]!.length : url.length < minLength) return false
		let position = 0
		for (let index = 0; index < segments.length; index++) {
			const segment = segments[index]!
			const last = index === segments.length - 1
			if (last) {
				const tailStart = url.length - segment.length
				if (tailStart < position) return false
				position = tailStart
			}
			const limit = index === 0 || last ? position : url.length - segment.length
			for (; position <= limit; position++) {
				let offset = 0
				for (; offset < segment.length; offset++) {
					const token = segment[offset]
					if (token !== '?' && url[position + offset] !== token) break
				}
				if (offset === segment.length) break
			}
			if (position > limit) return false
			position += segment.length
		}
		return true
	}
}

export class FetchDomain {
	private enabled = false
	private patterns: Pattern[] = []
	private pending = new Set<string>()
	private bodyCache = new Map<string, Uint8Array>()
	/** Cap on fulfilled bodies retained for Fetch.getResponseBody. */
	private static readonly MAX_CACHED_BODIES = 50

	constructor(
		dispatcher: CDPDispatcher,
		private readonly event: EmitEvent,
		private readonly rpc: WorkerEndpoint,
	) {
		dispatcher.register('Fetch.enable', (p) => {
			this.enabled = true
			// CDP: omitted `patterns` means intercept everything. An empty list
			// would make matchesAnyPattern() reject every request instead.
			const rawPatterns = Array.isArray(p.patterns) ? p.patterns.filter(isRecord) : []
			const effective = rawPatterns.length > 0 ? rawPatterns : [{}]
			this.patterns = effective.map((pat) => ({
				matchUrl: compileUrlPattern(typeof pat.urlPattern === 'string' ? pat.urlPattern : '*'),
				resourceType: typeof pat.resourceType === 'string' ? pat.resourceType : undefined,
			}))
			return {}
		})
		dispatcher.register('Fetch.disable', () => {
			this.disable()
			return {}
		})

		dispatcher.register('Fetch.continueRequest', (p) => {
			const q = p as unknown as FetchContinueRequestParams
			this.settle(q.requestId, {
				action: 'continue',
				url: q.url,
				method: q.method,
				headers: this.headersToMap(q.headers),
				postData: q.postData ? new Uint8Array(nativeCrypto.base64Decode(q.postData)) : undefined,
			})
			return {}
		})
		dispatcher.register('Fetch.fulfillRequest', (p) => {
			const q = p as unknown as FetchFulfillRequestParams
			if (!this.pending.has(q.requestId)) return {}
			const body = q.body ? new Uint8Array(nativeCrypto.base64Decode(q.body)) : new Uint8Array(0)
			// Bounded: DevTools never releases fulfilled bodies explicitly.
			if (this.bodyCache.size >= FetchDomain.MAX_CACHED_BODIES) {
				const oldest = this.bodyCache.keys().next().value
				if (oldest !== undefined) this.bodyCache.delete(oldest)
			}
			this.bodyCache.set(q.requestId, body)
			this.settle(q.requestId, {
				action: 'fulfill',
				responseCode: q.responseCode,
				responseHeaders: (q.responseHeaders ?? []).map<[string, string]>((h) => [h.name, h.value]),
				body,
			})
			return {}
		})
		dispatcher.register('Fetch.failRequest', (p) => {
			const q = p as unknown as FetchFailRequestParams
			this.settle(q.requestId, { action: 'fail', reason: q.errorReason ?? q.reason ?? 'BlockedByClient' })
			return {}
		})
		dispatcher.registerNoop('Fetch.continueWithAuth')
		dispatcher.register('Fetch.continueResponse', (p) => {
			const q = p as unknown as FetchContinueResponseParams
			this.settle(q.requestId, { action: 'continue' })
			return {}
		})
		dispatcher.register('Fetch.getResponseBody', (p) => {
			const body = this.bodyCache.get(requiredString(p, 'requestId'))
			if (!body) return { body: '', base64Encoded: true }
			return { body: nativeCrypto.base64Encode(body), base64Encoded: true }
		})
	}

	private settle(requestId: string, result: InterceptResult): void {
		if (this.pending.delete(requestId)) {
			this.rpc.notify('fetchInterceptResult', { requestId, result })
		}
	}

	/** Detach: release every paused request, or the program hangs forever. */
	setConnected(connected: boolean): void {
		if (!connected) this.disable()
	}

	/** Drop a request canceled by the native fetch before DevTools replied. */
	onInterceptCanceled(requestId: string): void {
		this.pending.delete(requestId)
		this.bodyCache.delete(requestId)
	}

	private disable(): void {
		this.enabled = false
		this.patterns = []
		for (const requestId of this.pending) {
			this.rpc.notify('fetchInterceptResult', { requestId, result: null })
		}
		this.pending.clear()
		this.bodyCache.clear()
	}

	onInterceptRequest(data: FetchInterceptPayload): void {
		if (!this.enabled || !this.matchesAnyPattern(data.url, data.resourceType)) {
			this.rpc.notify('fetchInterceptResult', { requestId: data.requestId, result: null })
			return
		}
		const request: Record<string, unknown> = {
			url: data.url,
			method: data.method,
			headers: data.headers,
			initialPriority: 'High',
			referrerPolicy: 'strict-origin-when-cross-origin',
			postData: data.postData ? nativeCrypto.base64Encode(data.postData) : undefined,
		}
		this.event('Fetch.requestPaused', {
			requestId: data.requestId,
			request,
			frameId: 'cno-frame-1',
			resourceType: data.resourceType ?? 'Fetch',
		})
		this.pending.add(data.requestId)
	}

	private matchesAnyPattern(url: string, resourceType?: string): boolean {
		for (const pat of this.patterns) {
			if (!pat.matchUrl(url)) continue
			if (pat.resourceType && resourceType && pat.resourceType !== resourceType) continue
			return true
		}
		return false
	}

	private headersToMap(headers: FetchContinueRequestParams['headers']): Record<string, string> | undefined {
		if (!headers) return undefined
		const out: Record<string, string> = {}
		for (const h of headers) out[h.name] = h.value
		return out
	}
}
