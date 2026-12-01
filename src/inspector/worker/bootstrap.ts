import { hasSchemeId, resolvePath, toFileUrl } from '../../../cts/src/utils/path'
import { isRecord } from '../../../cts/src/utils/misc'
import { ConsoleDomain } from '../domains/console'
import { DebuggerDomain } from '../domains/debugger'
import { FetchDomain } from '../domains/fetch'
import { NetworkDomain } from '../domains/network'
import { registerProtocolHandlers } from '../domains/protocol'
import { RuntimeDomain } from '../domains/runtime'
import { TargetDomain } from '../domains/target'
import type { PausedEvent } from '../shared/cdp'
import { native, type DebugChannelWorker } from '../shared/native'
import {
	PipeKind,
	WorkerEvent,
	type BindingCalledPayload,
	type ConsolePayload,
	type FetchInterceptPayload,
	type FetchInterceptCanceledPayload,
	type NetFetchEvent,
	type NetServeEvent,
	type NetWSEvent,
	type PipeMsg,
	type ScriptParsedPayload,
} from '../shared/wire'
import { WorkerEndpoint } from '../transport/worker-endpoint'
import { CdpChannel, handleDevToolsConnection } from './connection'
import { CDPDispatcher } from './dispatcher'
import { startServer } from './server'

const worker = import.meta.use('worker');

interface DebugWorkerData {
	port: number
	host?: string
	channelHandle: ArrayBuffer
	entryFile?: string
	__cno_debug_worker: true
}

type WorkerErrorReport = {
	message: string
	stack?: string
	phase?: string
}


function isDebugWorkerData(value: unknown): value is DebugWorkerData {
	return isRecord(value)
		&& value.__cno_debug_worker === true
		&& typeof value.port === 'number'
		&& value.channelHandle instanceof ArrayBuffer
		&& (value.host === undefined || typeof value.host === 'string')
		&& (value.entryFile === undefined || typeof value.entryFile === 'string')
}

function getDebugWorkerData(): DebugWorkerData {
	if (!isDebugWorkerData(worker.workerData)) {
		throw new Error('debug worker: invalid workerData')
	}
	return worker.workerData
}

function isPromiseRejectionEvent(value: Event): value is PromiseRejectionEvent {
	return isRecord(value) && 'reason' in value && typeof value.preventDefault === 'function'
}

function toEntryUrl(entryFile?: string): string {
	if (!entryFile) return 'about:blank'
	if (hasSchemeId(entryFile)) return entryFile
	return toFileUrl(resolvePath(entryFile))
}

function reportWorkerError(report: WorkerErrorReport): void {
	try {
		// Id 0 needs no reply tracking and also works before endpoint construction.
		worker.pipe?.postMessage({
			kind: PipeKind.RpcReq, id: 0, method: 'workerError', params: report,
		} satisfies PipeMsg)
	} catch {
		// Ignore secondary reporting failures; preserving the original error matters more.
	}
}

globalThis.addEventListener?.('error', (event) => {
	if (!(event instanceof ErrorEvent)) return
	const error = event.error instanceof Error ? event.error : undefined
	reportWorkerError({
		message: event.message || error?.message || 'Unknown worker error',
		stack: error?.stack,
		phase: 'global error',
	})
})

globalThis.addEventListener?.('unhandledrejection', (event) => {
	if (!isPromiseRejectionEvent(event)) return
	const reason = event.reason
	const error = reason instanceof Error ? reason : new Error(String(reason))
	reportWorkerError({
		message: error.message,
		stack: error.stack,
		phase: 'unhandledrejection',
	})
})

export function bootstrapDebugWorker(): void {
	const { pipe } = worker
	const workerData = getDebugWorkerData()
	if (!pipe) throw new Error('debug worker: worker pipe not available')

	const dc: DebugChannelWorker = native.getDebugChannel(workerData.channelHandle)
	const entryUrl = toEntryUrl(workerData.entryFile)

	const endpoint = new WorkerEndpoint(pipe, dc)
	globalThis.addEventListener('exit', () => endpoint.dispose(), { once: true })
	const dispatcher = new CDPDispatcher()
	const channel = new CdpChannel()
	const emit = channel.emit

	const debuggerDomain = new DebuggerDomain(dispatcher, emit, endpoint)
	const runtimeDomain = new RuntimeDomain(dispatcher, emit, endpoint)
	const consoleDomain = new ConsoleDomain(dispatcher, emit)
	const networkDomain = new NetworkDomain(dispatcher, emit, endpoint)
	const fetchDomain = new FetchDomain(dispatcher, emit, endpoint)
	const targetDomain = new TargetDomain(dispatcher, emit)
	registerProtocolHandlers(dispatcher, endpoint)
	targetDomain.setEntryUrl(entryUrl)

	endpoint.onEvent = (event: WorkerEvent, params: unknown): void => {
		switch (event) {
			case WorkerEvent.Paused: {
				endpoint.setPaused(true)
				debuggerDomain.onPaused(params as PausedEvent)
				break
			}
			case WorkerEvent.ScriptParsed: {
				const payload = params as ScriptParsedPayload
				debuggerDomain.onScriptParsed(payload)
				break
			}
			case WorkerEvent.Console: {
				const payload = params as ConsolePayload
				consoleDomain.onConsole(payload.method, payload.args, payload.timestamp, payload.callFrames)
				// Runtime owns its own half of console forwarding: it must be gated on
				// Runtime.enable and buffered until then. See RuntimeDomain.onConsole.
				runtimeDomain.onConsole(payload)
				break
			}
			case WorkerEvent.BindingCalled: {
				const payload = params as BindingCalledPayload
				runtimeDomain.onBindingCalled(payload.name, payload.payload)
				break
			}
			case WorkerEvent.NetFetch: {
				networkDomain.onFetchEvent(params as NetFetchEvent)
				break
			}
			case WorkerEvent.NetWs: {
				networkDomain.onWSEvent(params as NetWSEvent)
				break
			}
			case WorkerEvent.NetServe: {
				networkDomain.onServeEvent(params as NetServeEvent)
				break
			}
			case WorkerEvent.FetchIntercept: {
				fetchDomain.onInterceptRequest(params as FetchInterceptPayload)
				break
			}
			case WorkerEvent.FetchInterceptCanceled: {
				fetchDomain.onInterceptCanceled((params as FetchInterceptCanceledPayload).requestId)
				break
			}
		}
	}

	void startServer({
		port: workerData.port,
		host: workerData.host,
		entryUrl,
		onConnect: (ws) =>
			handleDevToolsConnection(ws, {
				channel,
				dispatcher,
				rpc: endpoint,
				debuggerDomain,
				runtimeDomain,
				consoleDomain,
				networkDomain,
				fetchDomain,
			}),
	}).then((handle) => {
		const { wsUrl } = handle
		globalThis.addEventListener('exit', () => handle.close(), { once: true })
		endpoint.notify('ready', { wsUrl })
	}).catch((error) => {
		endpoint.dispose()
		const err = error instanceof Error ? error : new Error(String(error))
		reportWorkerError({
			message: err.message,
			stack: err.stack,
			phase: 'startServer',
		})
		throw err
	})
}

try {
	bootstrapDebugWorker()
} catch (error) {
	const err = error instanceof Error ? error : new Error(String(error))
	reportWorkerError({
		message: err.message,
		stack: err.stack,
		phase: 'bootstrap',
	})
	throw err
}
