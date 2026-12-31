/** Network CDP domain (worker): maps native fetch/websocket events to Network.*. */

import { CDPError, CdpErrorCode } from '../worker/dispatcher'
import { isRecord } from '../shared/cdp'
import type { CDPDispatcher, EmitEvent } from '../worker/dispatcher'
import { requiredString } from './params'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import {
	setUserAgentOverride,
	setExtraHTTPHeaders,
} from '../../../cno/src/utils/network-hooks'
import { getMemoryTier, getTierLimits } from '../../../cno/src/utils/memory-tier'
import {
	NetworkEventKind,
	NetWSKind,
	type ConsoleCallFrame,
	type NetworkData,
	type NetworkEvent,
	type NetworkDone,
	type NetworkRequest,
	type NetWSEvent,
	type FetchConnection,
	type NetworkSource,
} from '../shared/wire'

const engine = import.meta.use('engine');
const nativeCrypto = import.meta.use('crypto');
const curl = import.meta.use('curl');
const algorithm = import.meta.use('algorithm');
const http = import.meta.use('http');

const { inspectorPreviewBodyBytes: MAX_BODY_PREVIEW_BYTES } = getTierLimits()
const memoryTier = getMemoryTier()
const MAX_CACHED_BODIES = { low: 20, normal: 100, high: 200 }[memoryTier]
const BODY_PREVIEW_UNAVAILABLE = 'Content too large to display'
const MAX_SEARCH_MATCHES = 1000
const MAX_REQUEST_BODY_BYTES = { low: 16 * 1024, normal: 128 * 1024, high: 256 * 1024 }[memoryTier]
const FETCH_CONTEXT = { frameId: 'cno-fetch-frame-1', loaderId: 'cno-fetch-loader-1' }
const SERVE_CONTEXT = { frameId: 'cno-serve-frame-1', loaderId: 'cno-serve-loader-1' }

interface Cookie {
	name: string
	value: string
	domain: string
	path: string
	expires: number
	size: number
	httpOnly: boolean
	secure: boolean
	session: boolean
	sameSite?: string
}

interface RequestMeta {
	source: NetworkSource
	startTime: number
	url: string
	method: string
	requestHeaders: Record<string, string>
	resourceType: string
	lastSeen: number
	mimeType?: string
	truncated?: boolean
	stream?: Promise<unknown> | true
}

interface BodyEntry {
	data: Uint8Array | null
	mimeType?: string
}

interface WSRequestMeta {
	source: NetworkSource
	lastSeen: number
	requestHeaders: Record<string, string>
	requestHeadersText: string
}

function protocolFromVersion(version?: number): string {
	switch (version) {
		case curl.CURL_HTTP_VERSION_3: 		return 'h3'
		case curl.CURL_HTTP_VERSION_2TLS:
		case curl.CURL_HTTP_VERSION_2_0: 	return 'h2'
		case curl.CURL_HTTP_VERSION_1_0: 	return 'http/1.0'
		case curl.CURL_HTTP_VERSION_1_1:
		default:							return 'http/1.1'
	}
}

function statusText(status: number): string {
	return http.strstatus(status) ?? 'OK';
}

export class NetworkDomain {
	private enabled = false
	private cookies: Cookie[] = []
	private responseBodyCache = new Map<string, BodyEntry>()
	private responseBodyCacheBytes = 0
	private requestBodyCache = new Map<string, Uint8Array>()
	private reqMeta = new Map<string, RequestMeta>()
	private wsMeta = new Map<string, WSRequestMeta>()
	private lastCleanupTime = 0

	setConnected(connected: boolean): void {
		if (connected) return
		this.enabled = false
		this.cookies = []
		this.reqMeta.clear()
		this.wsMeta.clear()
		this.requestBodyCache.clear()
		this.responseBodyCache.clear()
		this.responseBodyCacheBytes = 0
	}

	constructor(dispatcher: CDPDispatcher, private readonly event: EmitEvent, private readonly rpc: WorkerEndpoint) {
		dispatcher.register('Network.enable', () => {
			this.enabled = true
			return {}
		})
		dispatcher.register('Network.disable', () => {
			this.setConnected(false)
			return {}
		})
		dispatcher.register('Network.setUserAgentOverride', (p) => {
			setUserAgentOverride(requiredString(p, 'userAgent') || null)
			return {}
		})
		dispatcher.register('Network.setExtraHTTPHeaders', (p) => {
			if (!isRecord(p.headers)) {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'headers' is required")
			}
			const headers: Record<string, string> = {}
			for (const [name, value] of Object.entries(p.headers)) {
				if (typeof value === 'string') headers[name] = value
			}
			setExtraHTTPHeaders(headers)
			return {}
		})
		dispatcher.register('Network.canEmulateNetworkConditions', () => ({ result: false }))
		dispatcher.register('Network.emulateNetworkConditions', (p) => {
			// Only no-throttle requests are supported.
			if (typeof p.offline !== 'boolean') {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'offline' is required")
			}
			for (const key of ['latency', 'downloadThroughput', 'uploadThroughput'] as const) {
				if (typeof p[key] !== 'number') {
					throw new CDPError(CdpErrorCode.InvalidParams, `CDP param '${key}' is required`)
				}
			}
			const wantsEmulation = p.offline === true
				|| (p.latency as number) > 0
				|| (p.downloadThroughput as number) > 0
				|| (p.uploadThroughput as number) > 0
			if (wantsEmulation) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'Network emulation is not supported')
			}
			return {}
		})
		dispatcher.registerNoop(
			'Network.setCacheDisabled', 'Network.setBypassServiceWorker',
			'Network.setAcceptedEncodings', 'Network.clearAcceptedEncodingsOverride',
			'Network.setAttachDebugStack', 'Network.replayXHR',
		)
		dispatcher.register('Network.streamResourceContent', async (p) => {
			const requestId = requiredString(p, 'requestId')
			const meta = this.reqMeta.get(requestId)
			if (!meta) throw new CDPError(CdpErrorCode.InvalidParams, 'Request not found')
			if (meta.stream) {
				await meta.stream
				return { bufferedData: '' }
			}
			meta.stream = this.rpc.call('streamResourceContent', { requestId, source: meta.source })
			let reply: unknown
			try {
				reply = await meta.stream
				meta.stream = true
			} catch (error) {
				meta.stream = undefined
				throw error
			}
			const bytes = isRecord(reply) ? reply.bufferedData : undefined
			return { bufferedData: bytes instanceof Uint8Array ? nativeCrypto.base64Encode(bytes) : '' }
		})
		dispatcher.register('Network.searchInResponseBody', (p) => {
			const requestId = requiredString(p, 'requestId')
			const query = requiredString(p, 'query')
			const entry = this.responseBodyCache.get(requestId)
			if (!entry) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'Request not found')
			}
			// Truncated entries contain no searchable bytes.
			if (entry.data === null) {
				throw new CDPError(CdpErrorCode.InvalidParams, BODY_PREVIEW_UNAVAILABLE)
			}
			const caseSensitive = p.caseSensitive === true
			const isRegex = p.isRegex === true
			let matches: (line: string) => boolean
			if (isRegex) {
				let re: RegExp
				// Each line is tested separately, so ^/$ need no multiline flag.
				try {
					re = new RegExp(query, caseSensitive ? '' : 'i')
				} catch {
					throw new CDPError(CdpErrorCode.InvalidParams, 'Invalid regular expression')
				}
				matches = (line) => { re.lastIndex = 0; return re.test(line) }
			} else {
				const needle = caseSensitive ? query : query.toLowerCase()
				matches = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle)
			}
			const text = engine.decodeString(entry.data)
			const result: Array<{ lineNumber: number; lineContent: string }> = []
			for (let start = 0, lineNumber = 0; start <= text.length && result.length < MAX_SEARCH_MATCHES; lineNumber++) {
				const end = text.indexOf('\n', start)
				let line = text.slice(start, end < 0 ? text.length : end)
				if (line.endsWith('\r')) line = line.slice(0, -1)
				if (matches(line)) result.push({ lineNumber, lineContent: line })
				if (end < 0) break
				start = end + 1
			}
			return { result }
		})

		dispatcher.register('Network.getCookies', () => ({ cookies: this.cookies }))
		dispatcher.register('Network.getAllCookies', () => ({ cookies: this.cookies }))
		dispatcher.register('Network.deleteCookies', (p) => {
			const name = requiredString(p, 'name')
			this.cookies = this.cookies.filter((c) => c.name !== name)
			return {}
		})
		dispatcher.register('Network.clearBrowserCookies', () => {
			this.cookies = []
			return {}
		})
		dispatcher.register('Network.setCookie', (p) => {
			requiredString(p, 'name')
			requiredString(p, 'value')
			this.cookies.push(this.makeCookie(p))
			return { success: true }
		})
		dispatcher.register('Network.setCookies', (p) => {
			if (!Array.isArray(p.cookies)) {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'cookies' is required")
			}
			for (const c of p.cookies.filter(isRecord)) this.cookies.push(this.makeCookie(c))
			return {}
		})
		dispatcher.registerNoop('Network.clearBrowserCache')

		dispatcher.register('Network.getResponseBody', (p) => {
			const requestId = requiredString(p, 'requestId')
			const entry = this.responseBodyCache.get(requestId)
			if (!entry) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'Request not found')
			}
			if (entry.data === null) return { body: BODY_PREVIEW_UNAVAILABLE, base64Encoded: false }
			const base64Encoded = !this.shouldTreatAsText(entry.mimeType, entry.data)
			return {
				body: base64Encoded ? nativeCrypto.base64Encode(entry.data) : engine.decodeString(entry.data),
				base64Encoded,
			}
		})
		dispatcher.register('Network.getRequestPostData', (p) => {
			const requestId = requiredString(p, 'requestId')
			const body = this.requestBodyCache.get(requestId)
			if (!body) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'Request not found')
			}
			return { postData: engine.decodeString(body) }
		})
	}

	private makeCookie(p: Record<string, unknown>): Cookie {
		const name = typeof p.name === 'string' ? p.name : ''
		const value = typeof p.value === 'string' ? p.value : ''
		return {
			name,
			value,
			domain: typeof p.domain === 'string' ? p.domain : '',
			path: typeof p.path === 'string' ? p.path : '/',
			expires: typeof p.expires === 'number' ? p.expires : -1,
			size: name.length + value.length,
			httpOnly: p.httpOnly === true,
			secure: p.secure === true,
			session: p.expires == null,
			sameSite: typeof p.sameSite === 'string' ? p.sameSite : undefined,
		}
	}

	onNetworkEvent(data: NetworkEvent): void {
		if (!this.enabled) return
		if (data.ev === NetworkEventKind.Req) {
			this.handleNetworkRequest(data, data.source === 'fetch'
				? data.resourceType ?? 'Fetch'
				: this.classifyServeResourceType(data.url, data.headers))
			return
		}
		const meta = this.reqMeta.get(data.requestId)
		if (!meta || meta.source !== data.source) return
		meta.lastSeen = data.timestamp
		this.cleanupStaleEntries(data.timestamp)
		switch (data.ev) {
			case NetworkEventKind.Res: {
				const start = meta.startTime
				if (data.source === 'serve') {
					meta.resourceType = this.classifyServeResourceType(data.url, meta.requestHeaders, data.headers)
					if (meta.resourceType === 'WebSocket') {
						this.reqMeta.delete(data.requestId)
						return
					}
				}
				const conn = data.source === 'fetch' ? data.connection : undefined
				const timing = conn?.timing
				meta.mimeType = timing?.contentType ?? this.headerValue(data.headers, 'content-type')
				const url = data.url ?? meta.url
				const requestHeaders = data.source === 'fetch' ? data.requestHeaders ?? meta.requestHeaders : meta.requestHeaders
				const responseHeadersText = timing?.responseHeadersText ?? this.buildHeadersText(data.headers, data.status, conn?.httpVersion)
				const requestHeadersText = timing?.requestHeadersText ?? this.buildRequestHeadersText(meta.method, url, requestHeaders, conn?.httpVersion)
				const actualRequestHeaders = timing?.requestHeadersText ? this.headersTextToRecord(timing.requestHeadersText, requestHeaders) : requestHeaders
				if (data.source === 'fetch') this.emitRequestExtraInfo(data.requestId, actualRequestHeaders, start)
				const context = data.source === 'serve' ? SERVE_CONTEXT : FETCH_CONTEXT
				this.event('Network.responseReceived', {
					requestId: data.requestId,
					loaderId: context.loaderId,
					timestamp: data.timestamp,
					type: meta.resourceType,
					frameId: context.frameId,
					hasExtraInfo: true,
					response: {
						status: data.status,
						headers: data.headers,
						fromDiskCache: false,
						fromServiceWorker: false,
						encodedDataLength: 0,
						url,
						statusText: data.source === 'serve' ? data.statusText ?? statusText(data.status) : statusText(data.status),
						headersText: responseHeadersText,
						requestHeaders: actualRequestHeaders,
						requestHeadersText,
						mimeType: meta.mimeType ?? '',
						connectionReused: (timing?.numConnects ?? 1) === 0,
						connectionId: conn ? this.connectionId(conn) : 0,
						remoteIPAddress: conn?.remoteIPAddress ?? '',
						remotePort: conn?.remotePort ?? 0,
						protocol: data.source === 'fetch' ? protocolFromVersion(conn?.httpVersion) : 'http/1.1',
						securityState: data.source === 'fetch' ? this.securityState(url, timing?.sslVerifyResult) : url.startsWith('https:') ? 'secure' : 'neutral',
						timing: data.source === 'fetch' ? this.buildTiming(start, conn) : this.buildServeTiming(start, data.timestamp),
					},
				})
				this.event('Network.responseReceivedExtraInfo', {
					requestId: data.requestId,
					blockedCookies: [],
					headers: data.headers,
					headersText: responseHeadersText,
					resourceIPAddressSpace: 'Unknown',
					statusCode: data.status,
					exemptedCookies: [],
				})
				break
			}
			case NetworkEventKind.Data:
				this.handleNetworkDataEvent(data, meta)
				break
			case NetworkEventKind.Done:
				this.reqMeta.delete(data.requestId)
				this.handleNetworkDoneEvent(data, meta)
				break
		}
	}

	onWSEvent(data: NetWSEvent): void {
		if (!this.enabled) return
		const { requestId, timestamp } = data
		if (data.ev === NetWSKind.Created) {
			this.reqMeta.delete(requestId)
			this.forgetBodies(requestId)
			const requestHeaders = Object.fromEntries(data.requestHeaders ?? [])
			const requestHeadersText = data.requestHeaders ? this.buildRequestHeadersText('GET', data.url, requestHeaders, data.source === 'fetch' ? 2 : undefined) : ''
			this.wsMeta.set(requestId, { source: data.source, lastSeen: timestamp, requestHeaders, requestHeadersText })
			this.cleanupStaleEntries(timestamp)
			this.event('Network.webSocketCreated', {
				requestId,
				url: data.url,
				initiator: this.buildInitiator(data.callFrames, data.source === 'serve' ? 'other' : 'script'),
			})
			if (data.requestHeaders) {
				this.event('Network.webSocketWillSendHandshakeRequest', {
					requestId, timestamp, wallTime: timestamp,
					request: { headers: requestHeaders, headersText: requestHeadersText },
				})
			}
			return
		}
		const meta = this.wsMeta.get(requestId)
		if (!meta || meta.source !== data.source) return
		meta.lastSeen = timestamp
		this.cleanupStaleEntries(timestamp)
		switch (data.ev) {
			case NetWSKind.Handshake: {
				const hdrs = Object.fromEntries(data.headers)
				const headersText = this.buildHeadersText(hdrs, data.status, data.source === 'fetch' ? 2 : undefined)
				this.event('Network.webSocketHandshakeResponseReceived', {
					requestId,
					timestamp,
					response: {
						status: data.status,
						statusText: statusText(data.status),
						headers: hdrs,
						headersText,
						requestHeaders: meta.requestHeaders,
						requestHeadersText: meta.requestHeadersText,
					},
				})
				break
			}
			case NetWSKind.Recv:
			case NetWSKind.Sent: {
				this.event(data.ev === NetWSKind.Recv ? 'Network.webSocketFrameReceived' : 'Network.webSocketFrameSent', {
					requestId,
					timestamp,
					response: { opcode: data.opcode, mask: data.masked, payloadData: data.payloadData },
				})
				break
			}
			case NetWSKind.Closed:
				this.wsMeta.delete(requestId)
				if (data.code != null && data.code !== 1000) {
					this.event('Network.webSocketFrameError', {
						requestId,
						timestamp,
						errorMessage: data.reason ? `WebSocket closed (${data.code}): ${data.reason}` : `WebSocket closed (${data.code})`,
					})
				}
				this.event('Network.webSocketClosed', { requestId, timestamp })
				break
		}
	}

	private handleNetworkRequest(data: NetworkRequest, resourceType: string): void {
		this.cleanupStaleEntries(data.timestamp)
		this.forgetBodies(data.requestId)
		if (resourceType === 'WebSocket') {
			this.reqMeta.delete(data.requestId)
			return
		}
		this.cacheRequestBody(data.requestId, data.postData)
		this.reqMeta.set(data.requestId, {
			source: data.source,
			startTime: data.timestamp,
			lastSeen: data.timestamp,
			url: data.url,
			method: data.method,
			requestHeaders: data.headers,
			resourceType,
		})
		const context = data.source === 'serve' ? SERVE_CONTEXT : FETCH_CONTEXT
		this.event('Network.requestWillBeSent', {
			requestId: data.requestId,
			loaderId: context.loaderId,
			documentURL: data.url,
			request: {
				url: data.url,
				method: data.method,
				headers: data.headers,
				hasPostData: data.postData != null,
				postData: data.postData ? engine.decodeString(data.postData.subarray(0, 1024)) : undefined,
				initialPriority: 'High',
				referrerPolicy: data.source === 'serve' ? 'no-referrer' : 'strict-origin-when-cross-origin',
				isLinkPreload: false,
			},
			timestamp: data.timestamp,
			wallTime: data.timestamp,
			initiator: this.buildInitiator(data.callFrames, data.source === 'serve' ? 'other' : 'script'),
			hasExtraInfo: true,
			redirectHasExtraInfo: false,
			type: resourceType,
			frameId: context.frameId,
		})
		// Fetch reports the actual wire request headers with its response.
		if (data.source === 'serve') {
			this.emitRequestExtraInfo(data.requestId, data.headers, data.timestamp)
		}
	}

	private emitRequestExtraInfo(requestId: string, headers: Record<string, string>, requestTime: number): void {
		this.event('Network.requestWillBeSentExtraInfo', {
			requestId,
			associatedCookies: [],
			headers,
			connectTiming: { requestTime },
			siteHasCookieInOtherPartition: false,
		})
	}

	private handleNetworkDataEvent(data: NetworkData, meta: RequestMeta): void {
		const params: Record<string, unknown> = {
			requestId: data.requestId,
			timestamp: data.timestamp,
			dataLength: data.byteLength,
			encodedDataLength: data.byteLength,
		}
		if (meta.stream) params.data = nativeCrypto.base64Encode(data.data)
		else meta.truncated ||= data.byteLength > MAX_BODY_PREVIEW_BYTES / 2
		this.event('Network.dataReceived', params)
	}

	private handleNetworkDoneEvent(data: NetworkDone, meta: RequestMeta): void {
		const { requestId, timestamp, body, totalBytes } = data
		let size = 0
		if (!meta.stream && (body?.length || totalBytes || meta.truncated !== undefined)) {
			const chunks = body ?? []
			for (const chunk of chunks) size += chunk.byteLength
			const incomplete = totalBytes !== undefined ? size !== totalBytes : !chunks.length && meta.truncated
			const bytes = incomplete || size > MAX_BODY_PREVIEW_BYTES ? null
				: chunks.length === 1 ? chunks[0] : algorithm.bytesConcat(chunks)
			this.cacheResponseBody(requestId, { data: bytes, mimeType: meta.mimeType })
		}
		if (data.success) {
			const encodedDataLength = data.source === 'fetch'
				? data.connection?.timing?.sizeDownload ?? data.connection?.downloadSize ?? totalBytes ?? size
				: size
			this.event('Network.loadingFinished', { requestId, timestamp, encodedDataLength, shouldReportCorbBlocking: false })
		} else {
			this.event('Network.loadingFailed', {
				requestId, timestamp, type: meta.resourceType,
				errorText: data.errorText ?? 'net::ERR_FAILED', canceled: false,
			})
		}
	}

	private classifyServeResourceType(
		url: string,
		requestHeaders: Record<string, string>,
		responseHeaders?: Record<string, string>,
	): string {
		const req = this.lowerCaseHeaders(requestHeaders)
		const res = this.lowerCaseHeaders(responseHeaders ?? {})
		const upgrade = req['upgrade'] ?? ''
		if (upgrade.toLowerCase() === 'websocket') return 'WebSocket'
		if ((res['upgrade'] ?? '').toLowerCase() === 'websocket') return 'WebSocket'
		if (res['sec-websocket-accept']) return 'WebSocket'

		const secFetchDest = (req['sec-fetch-dest'] ?? '').toLowerCase()
		if (secFetchDest === 'document') return 'Document'
		if (secFetchDest === 'style') return 'Stylesheet'
		if (secFetchDest === 'script') return 'Script'
		if (secFetchDest === 'image') return 'Image'
		if (secFetchDest === 'font') return 'Font'
		if (secFetchDest === 'video' || secFetchDest === 'audio') return 'Media'
		if (secFetchDest === 'empty') return 'Other'

		const accept = req['accept'] ?? ''
		const mime = res['content-type'] ?? ''
		const probe = `${accept};${mime};${url}`.toLowerCase()
		if (/\btext\/html\b/.test(probe) || /\.(html?|xhtml)(?:[?#]|$)/.test(probe)) return 'Document'
		if (/\btext\/css\b/.test(probe) || /\.css(?:[?#]|$)/.test(probe)) return 'Stylesheet'
		if (/\b(?:application|text)\/(?:javascript|ecmascript)\b/.test(probe) || /\.(?:m?js|cjs|ts|mts|cts)(?:[?#]|$)/.test(probe)) return 'Script'
		if (/\bimage\//.test(probe) || /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)(?:[?#]|$)/.test(probe)) return 'Image'
		if (/\bfont\//.test(probe) || /\.(?:woff2?|ttf|otf|eot)(?:[?#]|$)/.test(probe)) return 'Font'
		if (/\b(?:audio|video)\//.test(probe) || /\.(?:mp4|webm|mp3|wav|ogg|m4a|mov)(?:[?#]|$)/.test(probe)) return 'Media'
		return 'Other'
	}

	private lowerCaseHeaders(headers: Record<string, string>): Record<string, string> {
		const out: Record<string, string> = {}
		for (const key of Object.keys(headers)) out[key.toLowerCase()] = headers[key]
		return out
	}

	private cacheRequestBody(requestId: string, body?: Uint8Array): void {
		if (!body || body.byteLength === 0) return
		const slice = body.byteLength > MAX_REQUEST_BODY_BYTES ? body.subarray(0, MAX_REQUEST_BODY_BYTES) : body
		if (this.requestBodyCache.size >= MAX_CACHED_BODIES) {
			const oldest = this.requestBodyCache.keys().next().value
			if (oldest !== undefined) this.requestBodyCache.delete(oldest)
		}
		this.requestBodyCache.set(requestId, new Uint8Array(slice))
	}

	private forgetBodies(requestId: string): void {
		this.requestBodyCache.delete(requestId)
		const entry = this.responseBodyCache.get(requestId)
		if (entry) {
			this.responseBodyCacheBytes -= entry.data?.byteLength ?? 0
			this.responseBodyCache.delete(requestId)
		}
	}

	private cacheResponseBody(requestId: string, body: BodyEntry): void {
		this.responseBodyCache.set(requestId, body)
		this.responseBodyCacheBytes += body.data?.byteLength ?? 0
		while (this.responseBodyCache.size > MAX_CACHED_BODIES || this.responseBodyCacheBytes > MAX_BODY_PREVIEW_BYTES) {
			const [oldest, removed] = this.responseBodyCache.entries().next().value!
			this.responseBodyCacheBytes -= removed.data?.byteLength ?? 0
			this.responseBodyCache.delete(oldest)
		}
	}

	private buildTiming(start: number, conn?: FetchConnection): Record<string, number> {
		// curl phase durations are cumulative from request start; do not sum them.
		const t = conn?.timing
		if (!t) return { ...EMPTY_TIMING, requestTime: start }

		const out: Record<string, number> = { ...EMPTY_TIMING, requestTime: start }

		const phaseEnd = (duration: number | undefined): number =>
			duration != null ? Math.round(duration * 1000) : -1
		const debugMs = (epoch: number | undefined): number =>
			epoch != null ? Math.max(0, Math.round((epoch - start) * 1000)) : -1

		const dnsEndMs = phaseEnd(t.dnsDuration)
		if (dnsEndMs >= 0) { out.dnsStart = 0; out.dnsEnd = dnsEndMs }

		const connStartMs = dnsEndMs >= 0 ? dnsEndMs : 0
		const connEndMs = phaseEnd(t.connectDuration)
		if (connEndMs >= 0) { out.connectStart = connStartMs; out.connectEnd = connEndMs }

		const sslStartMs = connEndMs >= 0 ? connEndMs : connStartMs
		const sslEndMs = phaseEnd(t.sslDuration)
		if (sslEndMs >= 0 && sslEndMs > sslStartMs) { out.sslStart = sslStartMs; out.sslEnd = sslEndMs }

		const sendStartMs = sslEndMs >= 0 ? sslEndMs : connEndMs >= 0 ? connEndMs : 0
		const sendEndMs = phaseEnd(t.sendDuration)
		if (sendEndMs >= 0) {
			out.sendStart = sendStartMs
			out.sendEnd = Math.max(sendStartMs, sendEndMs)
		}
		const headerOutMs = debugMs(t.headerOutStart)
		if (headerOutMs >= 0) out.sendStart = headerOutMs
		const dataOutMs = debugMs(t.dataOutStart)
		if (dataOutMs >= 0) out.sendEnd = Math.max(out.sendStart >= 0 ? out.sendStart : dataOutMs, dataOutMs)

		const recvStartMs = phaseEnd(t.receiveHeadersDuration)
		if (recvStartMs >= 0) {
			out.receiveHeadersStart = sendEndMs >= 0 ? sendEndMs : recvStartMs
			out.receiveHeadersEnd = recvStartMs
		}
		const headerInMs = debugMs(t.headerInStart)
		if (headerInMs >= 0) {
			out.receiveHeadersStart = headerInMs
			if (out.receiveHeadersEnd < headerInMs) out.receiveHeadersEnd = headerInMs
		}

		// Content download: TTFB → transfer complete (CURLINFO_TOTAL_TIME).
		if (t.totalTime != null) {
			const contentEndMs = Math.round(t.totalTime * 1000)
			out.receiveContentStart = recvStartMs >= 0 ? recvStartMs : sendEndMs >= 0 ? sendEndMs : 0
			out.receiveContentEnd = Math.max(out.receiveContentStart, contentEndMs)
		}
		const dataInMs = debugMs(t.dataInStart)
		if (dataInMs >= 0) out.receiveContentStart = dataInMs

		if (out.connectEnd >= 0 && out.connectEnd < out.connectStart) out.connectEnd = out.connectStart
		if (out.sendEnd >= 0) {
			if (out.sendStart < 0) out.sendStart = out.sslEnd >= 0 ? out.sslEnd : out.connectEnd >= 0 ? out.connectEnd : 0
			if (out.sendEnd < out.sendStart) out.sendEnd = out.sendStart
		}
		if (out.receiveHeadersStart >= 0 && out.receiveHeadersStart < out.sendEnd) {
			out.receiveHeadersStart = out.sendEnd
		}
		if (out.receiveHeadersStart >= 0 && out.receiveHeadersEnd < out.receiveHeadersStart) {
			out.receiveHeadersEnd = out.receiveHeadersStart
		}
		if (out.receiveHeadersEnd >= 0 && out.receiveContentStart < out.receiveHeadersEnd) {
			out.receiveContentStart = out.receiveHeadersEnd
		}
		if (out.receiveContentStart >= 0 && out.receiveContentEnd < out.receiveContentStart) {
			out.receiveContentEnd = out.receiveContentStart
		}

		return out
	}

	private buildServeTiming(start: number, responseTime: number): Record<string, number> {
		const headersMs = Math.max(0, Math.round((responseTime - start) * 1000))
		return {
			...EMPTY_TIMING,
			requestTime: start,
			sendStart: 0,
			sendEnd: 0,
			receiveHeadersStart: headersMs,
			receiveHeadersEnd: headersMs,
			receiveContentStart: headersMs,
			receiveContentEnd: headersMs >= 0 ? headersMs : -1,
		}
	}

	private buildInitiator(callFrames?: ConsoleCallFrame[], emptyType = 'script'): Record<string, unknown> {
		const frames = callFrames ?? []
		if (frames.length === 0) return { type: emptyType }
		const top = frames[0]
		return {
			type: 'script',
			url: top?.url || top?.scriptId || '',
			lineNumber: top?.lineNumber ?? 0,
			columnNumber: top?.columnNumber ?? 0,
			stack: { callFrames: frames },
		}
	}

	private buildHeadersText(headers: Record<string, string>, status: number, httpVersion?: number): string {
		// h2+ has no textual status line; HTTP/1.x uses version-specific line.
		if (this.isHeaderBlockOnlyVersion(httpVersion)) return this.headerBlock(headers)
		const proto = httpVersion === 1 ? 'HTTP/1.0' : 'HTTP/1.1'
		return `${proto} ${status} ${statusText(status)}\r\n` + this.headerBlock(headers)
	}

	private buildRequestHeadersText(method: string, url: string, headers: Record<string, string>, httpVersion?: number): string {
		if (this.isHeaderBlockOnlyVersion(httpVersion)) return this.headerBlock(headers)
		const target = this.requestTarget(url)
		const proto = httpVersion === 1 ? 'HTTP/1.0' : 'HTTP/1.1'
		return `${method} ${target} ${proto}\r\n` + this.headerBlock(headers)
	}

	private isHeaderBlockOnlyVersion(httpVersion?: number): boolean {
		return httpVersion === 3 || httpVersion === 4 || httpVersion === 30
	}

	private requestTarget(url: string): string {
		try {
			const u = new URL(url)
			return `${u.pathname || '/'}${u.search}`
		} catch {
			return url || '/'
		}
	}

	private headersTextToRecord(headersText: string, fallback: Record<string, string>): Record<string, string> {
		const out: Record<string, string> = {}
		for (const line of headersText.split(/\r?\n/)) {
			if (!line || /^[A-Z]+ /.test(line) || /^HTTP\//i.test(line)) continue
			const colon = line.indexOf(':')
			if (colon <= 0) continue
			out[line.slice(0, colon).trim()] = line.slice(colon + 1).trim()
		}
		return Object.keys(out).length > 0 ? out : fallback
	}

	private headerBlock(headers: Record<string, string>): string {
		let out = ''
		for (const key of Object.keys(headers)) out += `${key}: ${headers[key]}\r\n`
		return out + '\r\n'
	}

	private headerValue(headers: Record<string, string>, name: string): string | undefined {
		const lowerName = name.toLowerCase()
		for (const key of Object.keys(headers)) {
			if (key.toLowerCase() === lowerName) return headers[key]
		}
		return undefined
	}

	private shouldTreatAsText(mimeType: string | undefined, body: Uint8Array): boolean {
		const mime = (mimeType ?? '').toLowerCase()
		const charset = mime.match(/(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/)?.[1]?.toLowerCase()
		if (charset && !/^(?:utf-?8|us-ascii|ascii)$/.test(charset)) return false
		if (mime.startsWith('text/')) return true
		if (/(?:^|\/)(json|xml|javascript|x-www-form-urlencoded)(?:$|[+;])/i.test(mime)) return true
		const sampleLen = Math.min(body.byteLength, 64)
		for (let i = 0; i < sampleLen; i++) {
			const ch = body[i]
			if (ch === undefined) continue
			if (ch === 0) return false
			if (ch < 0x09) return false
			if (ch > 0x0d && ch < 0x20) return false
		}
		return true
	}

	private connectionId(conn: FetchConnection): number {
		// Hash the remote endpoint into a deterministic numeric CDP connection id.
		return algorithm.fnv1a32(engine.encodeString(`${conn.remoteIPAddress ?? ''}:${conn.remotePort ?? 0}`))
	}

	private securityState(url: string, sslVerifyResult?: number): string {
		if (!url.startsWith('https:')) return 'neutral'
		if (sslVerifyResult == null) return 'unknown'
		return sslVerifyResult === 0 ? 'secure' : 'insecure'
	}

	// Evict by last activity so long-lived downloads keep their metadata.
	private cleanupStaleEntries(now: number): void {
		if (now - this.lastCleanupTime < 30) return
		this.lastCleanupTime = now
		const cutoff = now - 120
		for (const [id, meta] of this.reqMeta) {
			if (meta.lastSeen < cutoff) this.reqMeta.delete(id)
		}
		for (const [id, meta] of this.wsMeta) {
			if (meta.lastSeen < cutoff) this.wsMeta.delete(id)
		}
	}
}

const EMPTY_TIMING: Record<string, number> = {
	requestTime: -1,
	// Deno HttpClient uses curl; proxy overhead is included in connect timing.
	proxyStart: -1, proxyEnd: -1,
	dnsStart: -1, dnsEnd: -1,
	connectStart: -1, connectEnd: -1,
	sslStart: -1, sslEnd: -1,
	workerStart: -1, workerReady: -1, workerFetchStart: -1, workerRespondWithSettled: -1,
	sendStart: -1, sendEnd: -1,
	receiveHeadersStart: -1, receiveHeadersEnd: -1,
	receiveContentStart: -1, receiveContentEnd: -1,
}
