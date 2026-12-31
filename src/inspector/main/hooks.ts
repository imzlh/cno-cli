import { getTierLimits } from '../../../cno/src/utils/memory-tier'
import {
	captureUserNetworkCallFrames,
	getFetchHook,
	getFetchInterceptHook,
	getServeHook,
	getWebSocketHook,
	setFetchHook,
	setFetchInterceptHook,
	setServeHook,
	setWebSocketHook,
	type FetchDataInfo,
	type FetchFinishedInfo,
	type FetchHook,
	type FetchInterceptHook,
	type FetchRequestInfo,
	type FetchResponseInfo,
	type NetworkCallFrame as HookNetworkCallFrame,
	type InterceptResult,
	type ServeHook,
	type ServeResponseInfo,
	type WebSocketHook,
	type WSFrameInfo,
} from '../../../cno/src/utils/network-hooks'
import { getMemoryFile } from '../../../cts/src/utils/memfs'
import { toFileUrl } from '../../../cts/src/utils/path'
import { native } from '../shared/native'
import { CDPError, CdpErrorCode } from '../shared/errors'
import type { RpcParams } from '../shared/rpc-contract'
import { remapConsoleFrameDetailed, type SourceMapLookup } from '../shared/console-utils'
import { isUserFile, normalizeScriptPath } from '../shared/user-files'
import {
	NetworkEventKind,
	NetWSKind,
	WorkerEvent,
	type BindingCalledPayload,
	type ConsoleCallFrame,
	type ConsolePayload,
	type FetchInterceptPayload,
	type FetchInterceptCanceledPayload,
	type NetworkDone,
	type NetworkRequest,
	type NetworkResponse,
	type NetworkSource,
	type NetWSClosed,
	type NetWSCreated,
	type NetWSFrame,
	type NetWSHandshake,
	type ScriptParsedPayload,
} from '../shared/wire'
import type { MainEndpoint } from '../transport/main-endpoint'
import type { InspectorContextRegistry } from './context-registry'
import type { Serializer } from './remote-object'
import { readEnv } from '../../env'

const engine = import.meta.use('engine')
const evbus = import.meta.use('evbus')
const fs = import.meta.use('fs')
const algorithm = import.meta.use('algorithm')
const sourcemap = import.meta.use('sourcemap') as SourceMapLookup

const { inspectorPreviewBodyBytes, maxPendingBodyBytes } = getTierLimits()
const MAX_COMPLETED_BODIES = 50
const CONSOLE_HOOK_OFFSET = 4

interface ScriptRecord {
	sourcePath: string
	normalizedSpecPath: string
	normalizedSourcePath: string
	url?: string
}

interface ContextScriptRecord {
	executionContextId: number
	sourcePath: string
	parsed?: ScriptParsedPayload
}

interface BodyProgress {
	total: number
	updatedAt: number
}

interface BodyBuffer extends BodyProgress {
	chunks: Uint8Array[]
}

interface BodySourceState {
	buffers: Map<string, BodyBuffer>
	completed: Map<string, { data: Uint8Array; createdAt: number }>
	live: Map<string, BodyProgress>
	dropped: Map<string, BodyProgress>
	bytes: number
}

function readScriptText(path: string): string {
	try {
		const mem = getMemoryFile(path)
		return engine.decodeString(mem !== undefined ? mem : fs.readFile(path))
	} catch {
		return ''
	}
}

function createBodySourceState(): BodySourceState {
	return {
		buffers: new Map(),
		completed: new Map(),
		live: new Map(),
		dropped: new Map(),
		bytes: 0,
	}
}

type ConsoleMethod = (...args: never[]) => void

interface BindingRegistration {
	all: boolean
	contextIds: Set<number>
	contextNames: Set<string>
	nativeIds: Set<number>
	connectionId?: number
	bindingGeneration?: number
	callback: (name: string, payload: string, nativeContextId: number) => void
}

export class Hooks {
	private readonly pendingIntercepts = new Map<string, (result: InterceptResult | null) => void>()
	private readonly installedBindings = new Map<string, BindingRegistration>()
	private readonly scripts = new Map<string, ScriptRecord>()
	private readonly frameScripts = new Map<string, string>()
	private readonly contextualScripts = new Map<string, ContextScriptRecord>()
	private readonly pendingScripts = new Set<string>()
	private readonly sources = new Map<string, string>()
	private sourceUnits = 0
	// Chunks accumulate here until the Done event, which carries the whole body;
	// per-chunk pipe writes saturate the socket buffer.
	private readonly bodySources = {
		fetch: createBodySourceState(),
		serve: createBodySourceState(),
	}
	private lastBufferCleanupTime = 0
	private detachNetwork?: () => void
	private consoleOriginals: Record<string, ConsoleMethod> | null = null

	readonly scriptInitHook = (specPath: string, localPath?: string): void => {
		const sourcePath = localPath || specPath
		const script: ScriptRecord = {
			sourcePath,
			normalizedSpecPath: normalizeScriptPath(specPath),
			normalizedSourcePath: normalizeScriptPath(sourcePath),
		}
		if (this.scripts.has(specPath)) this.frameScripts.clear()
		this.scripts.set(specPath, script)
		if (this.frameScripts.size) this.indexFramePaths(specPath, script)
		const url = script.url = devtoolsScriptUrl(specPath, sourcePath)
		const str = readScriptText(sourcePath)
		const length = str.length
		let endLine = 0
		for (let pos = str.indexOf('\n'); pos !== -1; pos = str.indexOf('\n', pos + 1)) endLine++
		this.safeEmit(WorkerEvent.ScriptParsed, {
			scriptId: specPath,
			url,
			sourcePath,
			length,
			endLine,
			executionContextId: 1,
		} satisfies ScriptParsedPayload)
	}

	constructor(
		private readonly endpoint: MainEndpoint,
		private readonly serializer: Serializer,
		private readonly contexts?: InspectorContextRegistry,
		private readonly publishContexts?: () => void,
	) {}

	memoryUsage() {
		let completedFetchBodyBytes = 0
		let completedServeBodyBytes = 0
		for (const { data } of this.bodySources.fetch.completed.values()) completedFetchBodyBytes += data.byteLength
		for (const { data } of this.bodySources.serve.completed.values()) completedServeBodyBytes += data.byteLength
		return {
			pendingIntercepts: this.pendingIntercepts.size,
			fetchBodyBufferCount: this.bodySources.fetch.buffers.size,
			fetchBodyBufferBytes: this.bodySources.fetch.bytes,
			serveBodyBufferCount: this.bodySources.serve.buffers.size,
			serveBodyBufferBytes: this.bodySources.serve.bytes,
			completedFetchBodyCount: this.bodySources.fetch.completed.size,
			completedFetchBodyBytes,
			completedServeBodyCount: this.bodySources.serve.completed.size,
			completedServeBodyBytes,
			liveFetchStreamCount: this.bodySources.fetch.live.size,
			liveServeStreamCount: this.bodySources.serve.live.size,
		}
	}

	installAll(): void {
		if (this.detachNetwork) return
		evbus.get<{ retire(): void }>('cno.inspector', 'networkHooks')?.retire?.()
		this.installNetwork()
		this.installConsole()
	}

	getScriptSource(scriptId: string): string {
		const direct = this.scripts.get(scriptId)
		if (direct?.sourcePath) return readScriptText(direct.sourcePath)
		const normalized = normalizeScriptPath(scriptId)
		for (const [specPath, script] of this.scripts) {
			if (specPath === normalized || script.sourcePath === normalized ||
				script.normalizedSpecPath === normalized || script.normalizedSourcePath === normalized) {
				return readScriptText(script.sourcePath)
			}
		}
		return readScriptText(scriptId)
	}

	private indexFramePaths(specPath: string, script: ScriptRecord): void {
		this.frameScripts.getOrInsert(script.normalizedSpecPath, specPath)
		this.frameScripts.getOrInsert(script.normalizedSourcePath, specPath)
	}

	contextScript(scriptId: string) {
		const script = this.contextualScripts.get(scriptId)
		return script && { ...script, source: this.sources.get(scriptId) }
	}

	drainScripts(contexts: InspectorContextRegistry): ScriptParsedPayload[] {
		const { scripts: captured, overflowed } = native.drainScripts()
		if (overflowed) {
			this.sources.clear()
			this.sourceUnits = 0
		}
		for (const { contextId, file, source, isModule } of captured) {
			const context = contexts.contextForNativeContext(contextId)
			if (!context || !isUserFile(file)) continue
			const { scriptId, url } = this.frameLocationFor(file, context.id)
			if (!context.getScriptSource) {
				this.forgetSource(scriptId)
				this.sources.set(scriptId, source)
				this.sourceUnits += source.length
				while (this.sources.size > 256 || this.sourceUnits > 4 * 1024 * 1024) {
					const oldest = this.sources.keys().next().value
					if (oldest === undefined) break
					this.forgetSource(oldest)
				}
			}
			let endLine = 0
			for (let pos = source.indexOf('\n'); pos !== -1; pos = source.indexOf('\n', pos + 1)) endLine++
			this.contextualScripts.get(scriptId)!.parsed = {
				scriptId, url, sourcePath: file, executionContextId: context.id, isModule, length: source.length, endLine,
			}
			this.pendingScripts.add(scriptId)
		}
		const scripts: ScriptParsedPayload[] = []
		for (const scriptId of this.pendingScripts) {
			const script = this.contextualScripts.get(scriptId)?.parsed
			if (script) scripts.push(script)
		}
		this.pendingScripts.clear()
		return scripts
	}

	replaceContext(previousId: number, id: number): void {
		for (const [scriptId, entry] of this.contextualScripts) {
			if (entry.executionContextId !== previousId) continue
			const source = this.sources.get(scriptId)
			this.contextualScripts.delete(scriptId)
			this.pendingScripts.delete(scriptId)
			this.forgetSource(scriptId)
			const location = this.frameLocationFor(entry.sourcePath, id)
			if (entry.parsed) {
				this.contextualScripts.get(location.scriptId)!.parsed = { ...entry.parsed, ...location, executionContextId: id }
				this.pendingScripts.add(location.scriptId)
			}
			if (source !== undefined) {
				this.sources.set(location.scriptId, source)
				this.sourceUnits += source.length
			}
		}
	}

	private forgetSource(scriptId: string): void {
		this.sourceUnits -= this.sources.get(scriptId)?.length ?? 0
		this.sources.delete(scriptId)
	}

	disposeContext(id: number): void {
		for (const [scriptId, entry] of this.contextualScripts) {
			if (entry.executionContextId !== id) continue
			this.contextualScripts.delete(scriptId)
			this.pendingScripts.delete(scriptId)
			this.forgetSource(scriptId)
		}
	}

	frameLocationFor(file: string, executionContextId = 1): { scriptId: string; url: string } {
		if (executionContextId !== 1) {
			const scriptId = 'cno-context:' + executionContextId + ':' + file
			if (!this.contextualScripts.has(scriptId)) {
				if (this.contextualScripts.size >= 4096) {
					const oldest = this.contextualScripts.keys().next().value
					if (oldest !== undefined) {
						this.contextualScripts.delete(oldest)
						this.pendingScripts.delete(oldest)
						this.forgetSource(oldest)
					}
				}
				this.contextualScripts.set(scriptId, { executionContextId, sourcePath: file })
			}
			return { scriptId, url: devtoolsScriptUrl(file, file) }
		}
		if (!this.frameScripts.size) {
			for (const [specPath, script] of this.scripts) this.indexFramePaths(specPath, script)
		}
		const scriptId = this.frameScripts.get(normalizeScriptPath(file))
		if (scriptId === undefined) return { scriptId: file, url: devtoolsScriptUrl(file, file) }
		const script = this.scripts.get(scriptId)!
		return { scriptId, url: script.url ?? devtoolsScriptUrl(scriptId, script.sourcePath) }
	}

	private normalizeNetworkCallFrames(callFrames?: HookNetworkCallFrame[]): ConsoleCallFrame[] | undefined {
		if (!callFrames || callFrames.length === 0) return undefined
		const normalized: ConsoleCallFrame[] = []
		for (let index = 0; index < callFrames.length; index++) {
			const frame = callFrames[index]
			if (!frame?.scriptId && !frame?.url) continue
			const mapped = index === 0
				? remapConsoleFrameDetailed(frame.scriptId || frame.url, frame.lineNumber, frame.columnNumber, sourcemap, true)
				: {
					filePath: frame.scriptId || frame.url,
					lineNumber: frame.lineNumber,
					columnNumber: frame.columnNumber,
				}
			const loc = this.frameLocationFor(mapped.filePath)
			normalized.push({
				functionName: frame.functionName,
				scriptId: loc.scriptId,
				url: loc.url,
				lineNumber: mapped.lineNumber,
				columnNumber: mapped.columnNumber,
			})
			if (normalized.length >= 32) break
		}
		return normalized.length > 0 ? normalized : undefined
	}

	private networkHook(source: NetworkSource, active: () => boolean): FetchHook & ServeHook {
		const event = source === 'fetch' ? WorkerEvent.NetFetch : WorkerEvent.NetServe
		return {
			onRequest: (i: FetchRequestInfo) =>
				active() && this.safeEmit(event, {
					ev: NetworkEventKind.Req,
					requestId: i.requestId,
					timestamp: i.timestamp,
					url: i.url,
					method: i.method,
					headers: i.headers,
					postData: i.postData ?? undefined,
					callFrames: this.normalizeNetworkCallFrames(i.callFrames),
					...(source === 'fetch' ? { source, resourceType: i.resourceType } : { source }),
				} satisfies NetworkRequest),
			onResponse: (i: FetchResponseInfo & ServeResponseInfo) =>
				active() && this.safeEmit(event, {
					ev: NetworkEventKind.Res,
					requestId: i.requestId,
					timestamp: i.timestamp,
					url: i.url,
					status: i.status,
					...(source === 'fetch'
						? { source, headers: i.headers, requestHeaders: i.requestHeaders, connection: i.connection }
						: { source, statusText: i.statusText, headers: i.headers }),
				} satisfies NetworkResponse),
			onData: (data: FetchDataInfo) => active() && this.handleBodyData(source, data),
			onFinished: (i: FetchFinishedInfo) =>
				active() && this.finishBody({
					ev: NetworkEventKind.Done,
					requestId: i.requestId,
					timestamp: i.timestamp,
					success: i.success,
					errorText: i.errorText,
					...(source === 'fetch' ? { source, connection: i.connection } : { source }),
				} satisfies NetworkDone),
		}
	}

	private installNetwork(): void {
		const active = () => this.detachNetwork === detach
		const emitFrame = (i: WSFrameInfo, ev: NetWSKind.Recv | NetWSKind.Sent): void => {
			if (active()) this.safeEmit(WorkerEvent.NetWs, {
				ev,
				source: i.source,
				requestId: i.requestId,
				opcode: i.opcode,
				masked: i.masked,
				payloadData: i.payloadData,
				timestamp: i.timestamp,
			} satisfies NetWSFrame)
		}

		const websocket: WebSocketHook = {
			onCreated: (i) =>
				active() && this.safeEmit(WorkerEvent.NetWs, {
					ev: NetWSKind.Created,
					source: i.source,
					requestId: i.requestId,
					url: i.url,
					requestHeaders: i.requestHeaders,
					callFrames: this.normalizeNetworkCallFrames(i.callFrames),
					timestamp: i.timestamp,
				} satisfies NetWSCreated),
			onHandshake: (i) =>
				active() && this.safeEmit(WorkerEvent.NetWs, {
					ev: NetWSKind.Handshake,
					source: i.source,
					requestId: i.requestId,
					status: i.status,
					headers: i.headers,
					timestamp: i.timestamp,
				} satisfies NetWSHandshake),
			onFrameReceived: (i) => emitFrame(i, NetWSKind.Recv),
			onFrameSent: (i) => emitFrame(i, NetWSKind.Sent),
			onClosed: (i) =>
				active() && this.safeEmit(WorkerEvent.NetWs, {
					ev: NetWSKind.Closed,
					source: i.source,
					requestId: i.requestId,
					code: i.code,
					reason: i.reason,
					timestamp: i.timestamp,
				} satisfies NetWSClosed),
		}

		const intercept: FetchInterceptHook = {
			onRequest: ({ requestId, url, method, headers, postData, resourceType }) => {
				if (!active()) return Promise.resolve(null)
				const { promise, resolve } = Promise.withResolvers<InterceptResult | null>()
				this.pendingIntercepts.set(requestId, resolve)
				const sent = this.safeEmit(WorkerEvent.FetchIntercept, {
					requestId, url, method, headers, postData: postData ?? undefined, resourceType,
				} satisfies FetchInterceptPayload)
				if (!sent) this.resolveIntercept(requestId, null)
				return promise
			},
			cancelRequest: (requestId) => {
				if (!active()) return
				this.resolveIntercept(requestId, null)
				this.safeEmit(WorkerEvent.FetchInterceptCanceled, {
					requestId,
				} satisfies FetchInterceptCanceledPayload)
			},
		}
		const fetch = this.networkHook('fetch', active)
		const serve = this.networkHook('serve', active)
		const bridge = { getFetchHook, getServeHook, captureCallFrames: captureUserNetworkCallFrames, retire: () => this.teardown() }
		const detach = () => {
			if (getFetchHook() === fetch) setFetchHook(null)
			if (getServeHook() === serve) setServeHook(null)
			if (getWebSocketHook() === websocket) setWebSocketHook(null)
			if (getFetchInterceptHook() === intercept) setFetchInterceptHook(null)
			if (evbus.get('cno.inspector', 'networkHooks') === bridge) evbus.delete('cno.inspector', 'networkHooks')
		}
		this.detachNetwork = detach
		setFetchHook(fetch)
		setServeHook(serve)
		setWebSocketHook(websocket)
		setFetchInterceptHook(intercept)
		evbus.set('cno.inspector', 'networkHooks', bridge)
	}

	resolveIntercept(requestId: string, result: InterceptResult | null): void {
		const resolve = this.pendingIntercepts.get(requestId)
		if (!resolve) return
		this.pendingIntercepts.delete(requestId)
		resolve(result)
	}

	releasePendingIntercepts(): void {
		for (const resolve of this.pendingIntercepts.values()) resolve(null)
		this.pendingIntercepts.clear()
	}

	enableStreamingForRequest(requestId: string, source?: NetworkSource): Uint8Array {
		const now = Date.now()
		const chunks = source
			? this.startStreaming(this.bodySources[source], requestId, now)
			: this.startStreaming(this.bodySources.fetch, requestId, now)
				.concat(this.startStreaming(this.bodySources.serve, requestId, now))
		this.cleanupStaleBodyBuffers(now)
		return chunks.length === 1 ? new Uint8Array(chunks[0]) : algorithm.bytesConcat(chunks)
	}

	private startStreaming(state: BodySourceState, requestId: string, updatedAt: number): Uint8Array[] {
		const { chunks, total } = this.takeBody(state, requestId)
		state.live.set(requestId, { total, updatedAt })
		return chunks ?? []
	}

	private installConsole(): void {
		// Without this guard a second install captures the FIRST install's wrappers
		// as originals, so teardown restores a wrapper and the hook becomes permanent.
		if (this.consoleOriginals) return
		const con = globalThis.console;
		const methods = ['log', 'warn', 'error', 'info', 'debug', 'dir', 'trace', 'table', 'assert', 'time', 'timeEnd', 'timeLog', 'count', 'countReset', 'group', 'groupEnd'] as const
		const originals: Record<string, ConsoleMethod> = {}
		for (const m of methods) {
			const fn = con[m];
			if (typeof fn === 'function') originals[m] = fn;
		}
		this.consoleOriginals = originals

		for (const method of methods) {
			const orig = originals[method]
			if (!orig) continue
			con[method] = (...args: unknown[]) => {
				const callFrames = this.captureConsoleCallFrames()
				Reflect.apply(orig, globalThis.console, args)
				try {
					const serialized = args.map(a => this.serializer.serialize(a, 'console', { preview: true }))

					this.safeEmit(WorkerEvent.Console, {
						method,
						args: serialized,
						timestamp: Date.now(),
						callFrames: callFrames.length > 0 ? callFrames : undefined,
					} satisfies ConsolePayload)
				} catch { /* ignore serialization errors */ }
			}
		}
	}

	private captureConsoleCallFrames(): ConsoleCallFrame[] {
		const callFrames: ConsoleCallFrame[] = []
		try {
			const depth = native.getStackDepth()
			for (let level = CONSOLE_HOOK_OFFSET; level < depth && callFrames.length < 32; level++) {
				let info: ReturnType<typeof native.getFrameInfo> | null = null
				try {
					info = native.getFrameInfo(level)
				} catch { continue }
				if (!info) continue
				const fname = info.func?.name || ''
				const mapped = level === CONSOLE_HOOK_OFFSET
					? remapConsoleFrameDetailed(info.file, info.line, info.column, sourcemap)
					: {
						filePath: info.file,
						lineNumber: info.line - 1,
						columnNumber: info.column - 1,
					}
				if (!isUserFile(mapped.filePath)) continue
				const loc = this.frameLocationFor(mapped.filePath)
				callFrames.push({
					functionName: fname,
					scriptId: loc.scriptId,
					url: loc.url,
					lineNumber: mapped.lineNumber,
					columnNumber: mapped.columnNumber,
				})
			}
		} catch { /* ignore frame inspection errors */ }
		return callFrames
	}

	installBinding(name: string, selector: Omit<RpcParams['addBinding'], 'name'> = {}): void {
		const { executionContextId, executionContextName, connectionId, bindingGeneration } = selector
		if (executionContextId !== undefined && executionContextName !== undefined) {
			throw new CDPError(CdpErrorCode.InvalidParams, 'Binding context selectors are mutually exclusive')
		}
		if (executionContextId !== undefined && (!Number.isSafeInteger(executionContextId) || executionContextId < 1)) {
			throw new CDPError(CdpErrorCode.InvalidParams, 'executionContextId must be a positive safe integer')
		}
		if (executionContextName !== undefined && typeof executionContextName !== 'string') {
			throw new CDPError(CdpErrorCode.InvalidParams, 'executionContextName must be a string')
		}
		this.contexts?.reconcile()
		if (executionContextId !== undefined) {
			if (!this.contexts && executionContextId !== 1) throw new CDPError(CdpErrorCode.ServerError, 'Unknown execution context')
			this.contexts?.select({ contextId: executionContextId })
		}
		let registration = this.installedBindings.get(name)
		if (registration && connectionId !== undefined && registration.connectionId !== undefined && registration.connectionId !== connectionId) {
			native.removeBinding(name)
			this.installedBindings.delete(name)
			registration = undefined
		}
		if (!registration) {
			const created: BindingRegistration = {
				all: false, contextIds: new Set(), contextNames: new Set(), nativeIds: new Set(),
				connectionId, bindingGeneration,
				callback: (bindingName, payload, nativeContextId) => {
					if (this.installedBindings.get(name) !== created) return
					this.contexts?.reconcile()
					const mainNativeId = this.contexts?.mainNativeId ?? native.getContextId()
					const context = this.contexts?.contextForNativeContext(nativeContextId)
					if (nativeContextId !== mainNativeId && !context) return
					const executionContextId = context?.id ?? 1
					if (!created.all && !created.contextIds.has(executionContextId) && !created.contextNames.has(context?.name ?? 'cno')) return
					this.publishContexts?.()
					this.safeEmit(WorkerEvent.BindingCalled, {
						name: bindingName,
						payload,
						executionContextId,
						...(created.connectionId !== undefined ? { connectionId: created.connectionId } : {}),
						...(created.bindingGeneration !== undefined ? { bindingGeneration: created.bindingGeneration } : {}),
					} satisfies BindingCalledPayload)
				},
			}
			registration = created
		}
		const candidate: BindingRegistration = {
			...registration,
			all: registration.all || (executionContextId === undefined && executionContextName === undefined),
			contextIds: new Set(registration.contextIds),
			contextNames: new Set(registration.contextNames),
		}
		if (executionContextId !== undefined) candidate.contextIds.add(executionContextId)
		if (executionContextName !== undefined) candidate.contextNames.add(executionContextName)
		const targets = [...this.bindingTargets(candidate)].filter(nativeId => !registration.nativeIds.has(nativeId))
		const originals = new Map<number, { global: object; descriptor?: PropertyDescriptor }>()
		for (const nativeId of targets) {
			if (nativeId === 0) continue
			const global = native.evalInContext(nativeId, 'this', '<inspector>') as object
			const descriptor = Object.getOwnPropertyDescriptor(global, name)
			if ((descriptor && !descriptor.configurable) || (!descriptor && !Object.isExtensible(global))) {
				throw new CDPError(CdpErrorCode.ServerError, 'Cannot install inspector binding on this global')
			}
			originals.set(nativeId, { global, descriptor })
		}
		const installed: number[] = []
		try {
			for (const nativeId of targets) {
				native.installBinding(name, registration.callback, nativeId)
				installed.push(nativeId)
			}
		} catch (error) {
			for (const nativeId of installed.reverse()) {
				native.removeBinding(name, nativeId)
				const original = originals.get(nativeId)
				if (!original) continue
				if (original.descriptor) Reflect.defineProperty(original.global, name, original.descriptor)
				else Reflect.deleteProperty(original.global, name)
			}
			throw error
		}
		registration.all = candidate.all
		registration.contextIds = candidate.contextIds
		registration.contextNames = candidate.contextNames
		registration.connectionId = connectionId ?? registration.connectionId
		registration.bindingGeneration = bindingGeneration ?? registration.bindingGeneration
		for (const nativeId of installed) registration.nativeIds.add(nativeId)
		this.installedBindings.set(name, registration)
	}

	private bindingTargets(registration: BindingRegistration, strict = true): Set<number> {
		if (registration.all) return new Set([0])
		const targets = new Set<number>()
		if (registration.contextIds.has(1) || registration.contextNames.has('cno')) targets.add(this.contexts?.mainNativeId ?? native.getContextId())
		for (const context of this.contexts?.list() ?? []) {
			if (!registration.contextIds.has(context.id) && !registration.contextNames.has(context.name)) continue
			const record = this.contexts!.select({ contextId: context.id })!
			if (record.nativeContextId === undefined) {
				if (strict) throw new CDPError(CdpErrorCode.ServerError, 'Bindings are not supported by this execution context')
				continue
			}
			targets.add(record.nativeContextId)
		}
		return targets
	}

	reconcileBindings(): void {
		for (const [name, registration] of this.installedBindings) {
			const targets = this.bindingTargets(registration, false)
			for (const nativeId of targets) {
				if (registration.nativeIds.has(nativeId)) continue
				try {
					native.installBinding(name, registration.callback, nativeId)
					registration.nativeIds.add(nativeId)
				} catch {}
			}
			if (registration.all) continue
			for (const nativeId of registration.nativeIds) {
				if (targets.has(nativeId)) continue
				native.removeBinding(name, nativeId)
				registration.nativeIds.delete(nativeId)
			}
		}
	}

	removeBinding(name: string, connectionId?: number, bindingGeneration?: number): void {
		const registration = this.installedBindings.get(name)
		if (!registration) return
		if (connectionId !== undefined && registration.connectionId !== connectionId) return
		if (bindingGeneration !== undefined && registration.bindingGeneration !== bindingGeneration) return
		native.removeBinding(name)
		this.installedBindings.delete(name)
	}

	clearBindings(connectionId?: number): void {
		for (const [name, registration] of this.installedBindings) {
			if (connectionId !== undefined && registration.connectionId !== connectionId) continue
			this.removeBinding(name, connectionId)
		}
	}

	teardown(): void {
		const errors: unknown[] = []
		const detach = this.detachNetwork
		this.detachNetwork = undefined
		try { detach?.() } catch (error) { errors.push(error) }
		this.releasePendingIntercepts()
		for (const name of this.installedBindings.keys()) {
			try { this.removeBinding(name) } catch (error) { errors.push(error) }
		}
		this.installedBindings.clear()
		this.scripts.clear()
		this.frameScripts.clear()
		this.contextualScripts.clear()
		this.pendingScripts.clear()
		this.sources.clear()
		this.sourceUnits = 0
		for (const state of Object.values(this.bodySources)) {
			state.buffers.clear()
			state.bytes = 0
			state.live.clear()
			state.dropped.clear()
			state.completed.clear()
		}
		if (this.consoleOriginals) {
			const originals = this.consoleOriginals
			this.consoleOriginals = null
			try {
				const con = globalThis.console
				for (const [m, fn] of Object.entries(originals)) {
					try {
						if (!Reflect.set(con, m, fn)) throw new TypeError(`Cannot restore console.${m}`)
					} catch (error) { errors.push(error) }
				}
			} catch (error) { errors.push(error) }
		}
		if (errors.length > 0) throw new AggregateError(errors, 'Inspector hook cleanup failed')
	}

	private safeEmit(ev: WorkerEvent, params: unknown): boolean {
		try {
			return this.endpoint.emit(ev, params)
		} catch {
			return false
		}
	}

	private handleBodyData(source: NetworkSource, { requestId, data, timestamp }: FetchDataInfo): void {
		const state = this.bodySources[source]
		const now = Date.now()
		const live = state.live.get(requestId)
		const progress = live ?? state.dropped.get(requestId)
		let buffer = progress ? undefined : state.buffers.get(requestId)
		if (progress) progress.updatedAt = now
		else if (buffer) buffer.updatedAt = now
		this.cleanupStaleBodyBuffers(now)
		if (!progress) {
			if (!buffer) {
				buffer = { chunks: [], total: 0, updatedAt: now }
				state.buffers.set(requestId, buffer)
			}
			const truncated = buffer.total + data.byteLength > inspectorPreviewBodyBytes
			if (!truncated && this.ensureBodyCapacity(state, buffer, data.byteLength)) {
				buffer.chunks.push(new Uint8Array(data))
				buffer.total += data.byteLength
				state.bytes += data.byteLength
				return
			}
			this.dropRequestBody(state, requestId, buffer, data.byteLength, truncated)
		} else {
			progress.total += data.byteLength
		}
		this.safeEmit(source === 'fetch' ? WorkerEvent.NetFetch : WorkerEvent.NetServe, {
			ev: NetworkEventKind.Data,
			source, requestId, timestamp,
			data: live ? new Uint8Array(data) : new Uint8Array(0),
			byteLength: data.byteLength,
		})
	}

	private takeBody(state: BodySourceState, requestId: string) {
		const buffer = state.buffers.get(requestId)
		const completed = state.completed.get(requestId)
		const total = (state.live.get(requestId) ?? state.dropped.get(requestId) ?? buffer)?.total ?? 0
		if (buffer) {
			state.bytes -= buffer.total
			state.buffers.delete(requestId)
		}
		state.completed.delete(requestId)
		state.live.delete(requestId)
		state.dropped.delete(requestId)
		return { chunks: completed ? [completed.data] : buffer?.chunks, total }
	}

	private finishBody(payload: NetworkDone): void {
		const { chunks, total } = this.takeBody(this.bodySources[payload.source], payload.requestId)
		this.cleanupStaleBodyBuffers(Date.now())
		payload.body = chunks
		payload.totalBytes = total
		this.safeEmit(payload.source === 'fetch' ? WorkerEvent.NetFetch : WorkerEvent.NetServe, payload)
	}

	private maxPendingBodyBytes(): number {
		const raw = readEnv('CNO_INSPECTOR_PENDING_BODY_MAX_BYTES')
		const parsed = Number(raw)
		return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : maxPendingBodyBytes
	}

	private dropRequestBody(state: BodySourceState, id: string, buffer: BodyBuffer, incoming = 0, truncated = false): void {
		const { chunks, total, updatedAt } = buffer
		if (truncated || chunks.length) {
			const data = chunks.length === 1 ? chunks[0] : algorithm.bytesConcat(chunks)
			if (state.completed.size >= MAX_COMPLETED_BODIES) state.completed.delete(state.completed.keys().next().value!)
			state.completed.set(id, { data, createdAt: Date.now() })
		}
		state.bytes -= total
		state.dropped.set(id, { total: total + incoming, updatedAt })
		if (truncated) {
			buffer.chunks = []
			buffer.total = 0
		} else {
			state.buffers.delete(id)
		}
	}

	private ensureBodyCapacity(state: BodySourceState, current: BodyBuffer, incoming: number): boolean {
		const limit = this.maxPendingBodyBytes() - incoming
		if (state.bytes <= limit) return true
		if (current.total > limit) return false
		for (const [id, buffer] of state.buffers) {
			if (buffer === current || !buffer.total) continue
			this.dropRequestBody(state, id, buffer)
			if (state.bytes <= limit) return true
		}
		return false
	}

	private cleanupStaleBodyBuffers(now: number): void {
		if (now - this.lastBufferCleanupTime < 30_000) return
		this.lastBufferCleanupTime = now
		const cutoff = now - 120_000
		for (const state of Object.values(this.bodySources)) {
			for (const [id, buffer] of state.buffers) {
				if (buffer.updatedAt < (buffer.total ? cutoff : now - 30_000)) {
					state.bytes -= buffer.total
					state.buffers.delete(id)
				}
			}
			for (const [id, entry] of state.completed) {
				if (entry.createdAt < cutoff) state.completed.delete(id)
			}
			for (const pending of [state.live, state.dropped]) {
				for (const [id, progress] of pending) {
					if (progress.updatedAt < cutoff) pending.delete(id)
				}
			}
		}
	}
}

function devtoolsScriptUrl(specPath: string, sourcePath: string): string {
	if (specPath.startsWith('file:')) return specPath
	if (specPath.startsWith('http://') || specPath.startsWith('https://')) return specPath
	if (specPath.startsWith('jsr:')) return jsrDevtoolsUrl(specPath)
	if (specPath.startsWith('npm:')) return npmDevtoolsUrl(specPath)
	if (/^[A-Za-z]{2,}:/.test(specPath)) return `cno://modules/${encodePath(specPath)}`
	return toFileUrl(sourcePath)
}

function jsrDevtoolsUrl(specPath: string): string {
	const m = specPath.match(/^jsr:@([^/]+)\/([^@/]+)@([^/]+)\/?(.*)$/)
	if (!m) return `https://jsr.io/${encodePath(specPath.slice(4))}`
	const [, scope, name, version, path = ''] = m
	return `https://jsr.io/@${scope}/${name}/${version}${path ? `/${path}` : ''}`
}

function npmDevtoolsUrl(specPath: string): string {
	const rest = specPath.slice(4).replace(/^\/+/, '')
	return `npm://registry/${encodePath(rest)}`
}

function encodePath(path: string): string {
	return path.split('/').map(encodeURIComponent).join('/')
}
