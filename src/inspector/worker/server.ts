/** worker/server.ts — DevTools HTTP discovery plus the WebSocket upgrade. */

import { Server, type HttpRequest, type HttpResponse } from '@cnojs/http/server';
import { createWebSocketFromConnection } from '../../../cno/src/webapi/websocket';
import { log } from '../../../cts/src/utils/log';
import type { TargetDomain } from '../domains/target';

const engine = import.meta.use('engine');
const nativeCrypto = import.meta.use('crypto');

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface ServerOptions {
	port: number
	host?: string
	entryUrl: string
	getTarget?: TargetDomain['getTarget']
	onConnect: (ws: WebSocket) => void
	/** Bearer required on the websocket upgrade. */
	token?: string
}

export interface ServerHandle {
	wsUrl: string
	close: () => void
}

export function startServer(opts: ServerOptions): Promise<ServerHandle> {
	const { port, entryUrl, onConnect } = opts
	const targetId = 'ws/' + nativeCrypto.randomUUID()
	const wsPath = `/${targetId}`
	const hostname = opts.host || '127.0.0.1'
	const token = opts.token ?? nativeCrypto.randomUUID()
	const wsTarget = `${wsPath}?token=${encodeURIComponent(token)}`

	async function respondJson(res: HttpResponse, value: unknown): Promise<void> {
		const body = JSON.stringify(value)
		const bytes = engine.encodeString(body)
		await res.writeHead(200, 'OK', [
			['Content-Type', 'application/json; charset=UTF-8'],
			['Content-Length', String(bytes.length)],
		])
		await res.end(body)
	}

	// Timing-safe token comparison to avoid leaking leading bytes via response time.
	function safeEqual(a: string, b: string): boolean {
		if (a.length !== b.length) return false;
		let r = 0;
		for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
		return r === 0;
	}
	function hasValidToken(req: HttpRequest): boolean {
		const url = new URL(req.url, `ws://${host}`)
		const headerToken = req.headers.find(([n]) => n.toLowerCase() === 'x-cdp-token')?.[1] ?? ''
		return safeEqual(url.searchParams.get('token') ?? '', token) || safeEqual(headerToken, token)
	}

	function isValidPort(value: string): boolean {
		if (!/^\d+$/.test(value)) return false
		const port = Number(value)
		return port >= 0 && port <= 65535
	}

	function isIpv4Literal(value: string): boolean {
		const parts = value.split('.')
		return parts.length === 4 && parts.every((part) => {
			if (!/^\d{1,3}$/.test(part)) return false
			return Number(part) <= 255
		})
	}

	/** Do not rely on URL parsing here: the cno polyfill accepts invalid bracketed hosts. */
	function isIpv6Literal(value: string): boolean {
		if (value === '' || value.includes('%')) return false	// zone IDs are invalid in a URL host
		const halves = value.split('::')
		if (halves.length > 2) return false
		const compressed = halves.length === 2
		const head = halves[0] === '' ? [] : halves[0]!.split(':')
		const tail = compressed ? (halves[1] === '' ? [] : halves[1]!.split(':')) : []
		const groups = [...head, ...tail]
		// A trailing IPv4 form (::ffff:1.2.3.4) occupies the last two groups.
		let count = groups.length
		const last = groups[count - 1]
		if (last !== undefined && last.includes('.')) {
			if (!isIpv4Literal(last)) return false
			count += 1
		}
		if (compressed ? count > 7 : count !== 8) return false
		return groups.every((g, i) => (i === groups.length - 1 && g.includes('.')) || /^[0-9a-f]{1,4}$/.test(g))
	}

	/**
	 * DNS-rebinding guard: a browser cannot forge the Host header, so only IP
	 * literals and `localhost` are accepted.
	 */
	function validatedAuthority(hostHeader: string | undefined): string | null {
		// No Host at all is HTTP/1.0 or a raw non-browser client; a browser always sends one.
		if (hostHeader === undefined || hostHeader === '') return host
		let name = hostHeader.trim().toLowerCase()
		let port = String(boundPort)
		if (name.startsWith('[')) {
			const close = name.indexOf(']')
			if (close === -1) return null
			const rest = name.slice(close + 1)
			if (rest !== '') {
				if (!rest.startsWith(':') || !isValidPort(rest.slice(1))) return null
				port = rest.slice(1)
			}
			name = name.slice(1, close)
			return isIpv6Literal(name) ? `[${name}]:${port}` : null
		}
		const colonCount = name.split(':').length - 1
		if (colonCount > 1) return isIpv6Literal(name) ? `[${name}]:${port}` : null
		if (colonCount === 1) {
			const colon = name.lastIndexOf(':')
			port = name.slice(colon + 1)
			if (!isValidPort(port)) return null
			name = name.slice(0, colon)
		}
		return name === 'localhost' || name === hostname.toLowerCase() || isIpv4Literal(name)
			? `${name}:${port}` : null
	}

	/**
	 * A real frontend sends no Origin on the upgrade; a page always does. Reject
	 * cross-origin upgrades, since driving the debugger is arbitrary code execution.
	 */
	function isAllowedOrigin(origin: string | undefined): boolean {
		if (origin === undefined || origin === '') return true
		if (origin.startsWith('devtools://') || origin.startsWith('chrome-devtools://')) return true
		try {
			return validatedAuthority(new URL(origin).host) !== null
		} catch {
			return false
		}
	}

	const server = new Server(async (req: HttpRequest, res: HttpResponse): Promise<void> => {
		const path = req.url.split('?')[0]
		const headers = Object.fromEntries(req.headers.map(([n, v]): [string, string] => [n.toLowerCase(), v]));

		// Applies to every route: the discovery JSON leaks the ws URL + token, so no
		// rebound origin may reach it. Every Host occurrence must pass — the parser
		// does not reject duplicates, and last-wins would let `evil.com, 127.0.0.1` in.
		const hostValues = req.headers.filter(([n]) => n.toLowerCase() === 'host').map(([, v]) => v)
		const authorities = hostValues.map(validatedAuthority)
		if (authorities.some((authority) => authority === null)) {
			await res.writeHead(400, 'Bad Request', [['Content-Length', '0']]); await res.end(); return
		}

		if (path === wsPath && (headers['upgrade'] ?? '').toLowerCase() === 'websocket') {
			const originValues = req.headers.filter(([n]) => n.toLowerCase() === 'origin').map(([, v]) => v)
			if (!originValues.every((v) => isAllowedOrigin(v)) || !hasValidToken(req)) {
				await res.writeHead(403, 'Forbidden', [['Content-Length', '0']]); await res.end(); return
			}
			const wsKey = headers['sec-websocket-key'] ?? ''
			const digest = nativeCrypto.sha1(engine.encodeString(wsKey + WS_MAGIC))
			const accept = nativeCrypto.base64Encode(new Uint8Array(digest))
			await res.writeHead(101, 'Switching Protocols', [
				['Upgrade', 'websocket'],
				['Connection', 'Upgrade'],
				['Sec-WebSocket-Accept', accept],
			])
			const rawConn = res.upgrade()
			const ws = createWebSocketFromConnection(Promise.resolve({ socket: rawConn }));
			ws.onopen = (): void => {
				log.debug('debug', () => `devtools ws: new connection to ${wsPath}`)
				onConnect(ws)
			}
			return
		}

		// Discovery is unauthenticated, as in the real node inspector: a client must
		// read /json/version to learn the token, so gating it on that token cannot
		// work. The Host check above is the rebinding defense.
		if (path === '/json' || path === '/json/list' || path === '/json/version') {
			const wsRef = `${authorities[0] ?? host}${wsTarget}`
			const webSocketDebuggerUrl = `ws://${wsRef}`
			if (path === '/json/version') {
				await respondJson(res, { ...versionInfo, webSocketDebuggerUrl })
				return
			}
			const target = opts.getTarget?.()
			const frontend = target?.type === 'page'
				? 'inspector.html?experiments=true'
				: 'js_app.html?experiments=true&v8only=true'
			await respondJson(res, [{
				description: target?.description ?? 'cno',
				id: target?.targetId ?? targetId,
				title: target?.title ?? 'cno',
				type: target?.type ?? 'node',
				url: target?.url ?? entryUrl,
				devtoolsFrontendUrl: `devtools://devtools/bundled/${frontend}&ws=${wsRef}`,
				webSocketDebuggerUrl,
			}])
			return
		}

		await res.writeHead(404, 'Not Found', [['Content-Length', '0']])
		await res.end()
	}, { port, hostname })

	server.listen()
	const address = server.address()
	if (!address || !('port' in address)) {
		server.close()
		throw new Error('Inspector server did not bind a TCP address')
	}
	const boundPort = address.port
	const host = `${hostname.includes(':') ? `[${hostname}]` : hostname}:${boundPort}`
	const wsUrl = `ws://${host}${wsTarget}`
	const versionInfo = {
		Browser: 'cno/1.0',
		'Protocol-Version': '1.3',
		'User-Agent': 'cno',
		'V8-Version': '14.9.207.27',	// Chrome 149
		'WebKit-Version': '0.0',
	}
	void server.acceptLoop()
	return Promise.resolve({ wsUrl, close: () => server.close() })
}
