/** Debugger CDP domain (worker): breakpoints and the pause/resume state machine. */

import { log } from '../../../cts/src/utils/log'
import type {
	CallFrame,
	PausedEvent,
	SetBreakpointByUrlParams,
} from '../shared/cdp'
import { isRecord } from '../shared/cdp'
import { isSideEffectFree, sideEffectException } from './side-effect'
import { Step, type StepCode } from '../shared/native'
import type { PauseOnExceptionsState, RpcParams } from '../shared/rpc-contract'
import type { ExecutionContextDescription, ScriptParsedPayload } from '../shared/wire'
import { isUserFile, normalizeScriptPath } from '../shared/user-files'
import type { WorkerEndpoint } from '../transport/worker-endpoint'
import { CDPError, CdpErrorCode, type CDPDispatcher, type EmitEvent, type CDPSessionContext } from '../worker/dispatcher'
import { requiredString } from './params'

const timers = import.meta.use('timers')
const INITIAL_PAUSE_SETTLE_MS = 50
/**
 * Bound on holding a pause before `Debugger.enable` (the --inspect-brk race):
 * unbounded, serviceWhilePaused() parks the main thread forever. The timer is
 * cancelled as soon as enable arrives.
 */
const UNENABLED_PAUSE_GRACE_MS = 2000

interface KnownScript extends ScriptParsedPayload {
	revision?: number
	paths: string[]
	aliases: string[]
}

interface CdpBreakpoint {
	url?: string
	matchUrl?: string
	scripts: Set<string>
	line: number
	col?: number
}

type NativeBreakpoint = RpcParams['addBreakpoint']

function breakpointPath(path: string): string {
	return path.startsWith('file:') && /[?#]/.test(path) ? path : normalizeScriptPath(path)
}

function breakpointLocation(scriptId: string, bp: CdpBreakpoint) {
	return { scriptId, lineNumber: bp.line - 1, columnNumber: bp.col === undefined ? 0 : bp.col - 1 }
}

interface ResumeOwner {
	step: StepCode
	cleanup: boolean
	session?: CDPSessionContext
}

interface ResumeJob {
	epoch: number
	owner: ResumeOwner
	promise: Promise<Record<string, never>>
}

export class DebuggerDomain {
	private enabled = false
	private connected = false
	private paused = false
	private pauseEpoch = 0
	private pendingResume: ResumeJob | null = null
	private pauseOnExceptionsState: PauseOnExceptionsState = 'none'
	private breakpointsActive = true
	private nextBpId = 1
	private contexts?: Map<number, string>
	private knownScripts = new Map<string, KnownScript>()
	private cdpBreakpoints = new Map<string, CdpBreakpoint>()
	private nativeBreakpoints = new Map<string, NativeBreakpoint>()
	private pendingPausedEvent: (PausedEvent & { hitBreakpoints: string[] }) | null = null
	private pendingPausedTimer: number | null = null
	/** Bounds a pause held because Debugger is not enabled yet. See onPaused. */
	private unenabledPauseTimer: number | null = null
	private lastScriptParsedAt = 0

	constructor(
		dispatcher: CDPDispatcher,
		private readonly event: EmitEvent,
		private readonly rpc: WorkerEndpoint,
	) {
		dispatcher.register('Debugger.enable', () => {
			// The frontend is here: any bounded hold from onPaused has served its purpose
			// and flushPendingPausedSoon below takes over delivery of the held event.
			this.clearUnenabledPauseTimeout()
			// Idempotent, like V8: a second enable replays nothing, because a
			// duplicate scriptParsed duplicates the file in the sources tree. A
			// disable/enable cycle does replay, since `disable` clears `enabled`.
			if (!this.enabled) {
				this.enabled = true
				// knownScripts is a superset of the old pending list, so replaying
				// only that list hid every script loaded before a disable/enable.
				for (const script of this.knownScripts.values()) this.emitScriptParsed(script)
			}
			this.flushPendingPausedSoon()
			return { debuggerId: 'cno-debugger-1' }
		})
		dispatcher.register('Debugger.disable', async (_p, session) => {
			if (session && !session.isCurrent()) return {}
			this.enabled = false
			this.clearPendingPaused()
			this.cdpBreakpoints.clear()
			this.syncNativeBreakpoints()
			if (this.pauseOnExceptionsState !== 'none') {
				this.pauseOnExceptionsState = 'none'
				await this.rpc.call('setExceptionBreakpoint', { state: 'none' })
				if (session && !session.isCurrent()) return {}
			}
			// Disabling while paused must let the program continue (V8 does);
			// otherwise the main thread stays parked at the safepoint forever.
			if (this.paused) await this.doResume(Step.None, session)
			else {
				await this.rpc.call('releaseObjectGroup', { objectGroup: 'backtrace' })
				if (session && !session.isCurrent()) return {}
			}
			return {}
		})

		dispatcher.register('Debugger.pause', () => {
			if (!this.paused) this.rpc.signalInterrupt()
			return {}
		})
		dispatcher.register('Debugger.resume', (_p, session) => this.doResume(Step.None, session))
		dispatcher.register('Debugger.stepOver', (_p, session) => this.doResume(Step.Over, session))
		dispatcher.register('Debugger.stepInto', (_p, session) => this.doResume(Step.Into, session))
		dispatcher.register('Debugger.stepOut', (_p, session) => this.doResume(Step.Out, session))

		dispatcher.register('Debugger.setBreakpointsActive', (p) => {
			const active = p.active === true
			this.breakpointsActive = active
			if (active) this.syncNativeBreakpoints()
			return this.rpc.call('setBreakpointsActive', { active })
		})

		dispatcher.register('Debugger.setBreakpointByUrl', (p) => {
			const q = p as unknown as SetBreakpointByUrlParams
			// CDP requires one script locator: url, urlRegex or scriptHash. Only the
			// no-locator case is rejected; a locator that cannot become a path keeps
			// the lenient early return below, so no existing DevTools call changes.
			if (p.url === undefined && p.urlRegex === undefined && p.scriptHash === undefined) {
				throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'url', 'urlRegex' or 'scriptHash' is required")
			}
			const rawUrl = q.url ?? this.urlFromRegex(q.urlRegex)
			if (!rawUrl) return { breakpointId: '', locations: [] }
			const lineNumber = this.requireLineNumber(q.lineNumber)
			const matchUrl = breakpointPath(rawUrl)
			const bp: CdpBreakpoint = {
				url: rawUrl, matchUrl, scripts: new Set(), line: lineNumber + 1,
				col: q.columnNumber && q.columnNumber > 0 ? q.columnNumber + 1 : undefined,
			}
			const locations = []
			for (const script of this.knownScripts.values()) {
				if (!script.aliases.includes(matchUrl)) continue
				bp.scripts.add(script.scriptId)
				locations.push(breakpointLocation(script.scriptId, bp))
			}
			return { breakpointId: this.addBreakpoint(bp), locations }
		})
		dispatcher.register('Debugger.setBreakpoint', (p) => {
			const loc = this.parseLocation(p.location)
			this.requireLineNumber(loc.lineNumber)
			const script = this.knownScripts.get(loc.scriptId)
			if (!script) throw new CDPError(CdpErrorCode.ServerError, 'Could not find script with given id')
			const breakpointId = this.addBreakpoint({
				scripts: new Set([script.scriptId]), line: loc.lineNumber + 1,
				col: loc.columnNumber && loc.columnNumber > 0 ? loc.columnNumber + 1 : undefined,
			})
			return { breakpointId, actualLocation: loc }
		})
		dispatcher.register('Debugger.removeBreakpoint', (p) => {
			const id = requiredString(p, 'breakpointId')
			if (this.cdpBreakpoints.delete(id)) this.syncNativeBreakpoints()
			return {}
		})

		dispatcher.register('Debugger.setPauseOnExceptions', (p) => {
			const state = requiredString(p, 'state')
			if (state !== 'none' && state !== 'caught' && state !== 'uncaught' && state !== 'all') {
				throw new CDPError(CdpErrorCode.InvalidParams, `Unsupported pause-on-exceptions state: ${state}`)
			}
			if (this.pauseOnExceptionsState === state) return {}
			this.pauseOnExceptionsState = state
			return this.rpc.call('setExceptionBreakpoint', { state })
		})

		dispatcher.register('Debugger.getScriptSource', (p) => {
			const scriptId = requiredString(p, 'scriptId')
			if (!this.knownScripts.has(scriptId)) throw new CDPError(CdpErrorCode.ServerError, 'Could not find script with given id')
			return this.rpc.call('getScriptSource', { scriptId })
		})

		dispatcher.register('Debugger.evaluateOnCallFrame', (p) => {
			// Node answers {"code":-32000,"message":"Can only perform operation while
			// paused."}; a fabricated exceptionDetails would print a bogus error.
			if (!this.paused) {
				throw new CDPError(CdpErrorCode.ServerError, 'Can only perform operation while paused.')
			}
			const q = p as unknown as RpcParams['evaluate']
			// NOTE: side-effect.ts is a permissive BLOCKLIST, not a sandbox —
			// instance-method calls (`arr.pop()`, `process.exit(1)`) pass it, so a
			// preview can still mutate or kill the debuggee.
			if (q.throwOnSideEffect && !isSideEffectFree(q.expression)) return sideEffectException()
			return this.rpc.call('evaluate', {
				expression: q.expression,
				callFrameId: requiredString(p, 'callFrameId'),
				objectGroup: q.objectGroup ?? 'backtrace',
				returnByValue: q.returnByValue,
				generatePreview: q.generatePreview,
				throwOnSideEffect: q.throwOnSideEffect,
				paused: true,
			})
		})

		dispatcher.register('Debugger.setVariableValue', (p) => {
			// Paused-only, and gate on `paused` (set once onPaused ran), not
			// rpc.isPaused(), which is true before that event is processed.
			if (!this.paused) {
				throw new CDPError(CdpErrorCode.ServerError, 'Can only perform operation while paused.')
			}
			const q = p as unknown as RpcParams['setVariableValue']
			return this.rpc.call('setVariableValue', {
				scopeNumber: q.scopeNumber,
				variableName: q.variableName,
				newValue: q.newValue,
				callFrameId: requiredString(p, 'callFrameId'),
			})
		})

		// Stubs — acknowledged so DevTools doesn't error, but unsupported by cno.
		dispatcher.registerNoop(
			'Debugger.setAsyncCallStackDepth', 'Debugger.setBlackboxPatterns',
			'Debugger.setBlackboxedRanges', 'Debugger.setSkipAllPauses',
		)
		dispatcher.register('Debugger.setScriptSource', () => ({ status: 'CompileError' }))
		dispatcher.register('Debugger.searchInContent', () => ({ result: [] }))
		dispatcher.register('Debugger.getStackTrace', () => ({ stackTrace: { callFrames: [] } }))
		dispatcher.register('Debugger.restartFrame', () => ({ callFrames: [] }))
		dispatcher.registerNoop('Debugger.setReturnValue')
		dispatcher.register('Debugger.getPossibleBreakpoints', (p) => {
			const start = isRecord(p.start) ? p.start : undefined
			const end = isRecord(p.end) ? p.end : undefined
			const scriptId = typeof start?.scriptId === 'string' ? start.scriptId : undefined
			const startLineNumber = typeof start?.lineNumber === 'number' ? start.lineNumber : undefined
			if (!scriptId || startLineNumber == null) return { locations: [] }
			const script = this.knownScripts.get(scriptId)
			if (!script) return { locations: [] }
			const startLine = Math.max(0, startLineNumber)
			// CDP end is exclusive; if omitted, include all lines through the script end.
			const endLineNumber = typeof end?.lineNumber === 'number' ? end.lineNumber : undefined
			const endExclusive = endLineNumber != null
				? Math.min(endLineNumber, (script.endLine ?? startLine) + 1)
				: (script.endLine ?? startLine) + 1
			const locations: Array<{ scriptId: string; lineNumber: number }> = []
			for (let line = startLine; line < endExclusive && locations.length < 1000; line++) {
				locations.push({ scriptId: script.scriptId, lineNumber: line })
			}
			return { locations }
		})
	}

	private async releaseBacktraceQuietly(): Promise<void> {
		try {
			await this.rpc.call('releaseObjectGroup', { objectGroup: 'backtrace' })
		} catch {
			// Resume must proceed even if the paused object group was already gone.
		}
	}

	private doResume(
		step: StepCode,
		session?: CDPSessionContext,
		detachCleanup = false,
	): Promise<Record<string, never>> {
		if (!this.paused) return Promise.resolve({})
		const owner: ResumeOwner = { step, cleanup: detachCleanup, session }
		const existing = this.pendingResume
		if (existing?.epoch === this.pauseEpoch) {
			const current = existing.owner
			if (current.cleanup || (current.session !== undefined && !current.session.isCurrent())) existing.owner = owner
			return existing.promise
		}

		const { promise, resolve, reject } = Promise.withResolvers<Record<string, never>>()
		const job: ResumeJob = { epoch: this.pauseEpoch, owner, promise }
		this.pendingResume = job
		void this.releaseBacktraceQuietly().then(() => this.finishResume(job)).then(resolve, reject)
		return promise
	}

	private finishResume(job: ResumeJob): Record<string, never> {
		try {
			const owner = job.owner
			if (
				this.pendingResume !== job
				|| job.epoch !== this.pauseEpoch
				|| !this.paused
				|| (!owner.cleanup && owner.session !== undefined && !owner.session.isCurrent())
			) return {}
			this.paused = false
			this.pauseEpoch++
			this.rpc.setPaused(false)
			if (this.pauseEpoch !== job.epoch + 1 || this.pendingResume !== job || this.paused) return {}
			this.rpc.beginResume(owner.step)
			if (!owner.cleanup && this.connected && (!owner.session || owner.session.isCurrent())) {
				this.event('Debugger.resumed', {})
			}
			return {}
		} finally {
			if (this.pendingResume === job) this.pendingResume = null
		}
	}

	private urlFromRegex(regex?: string): string {
		if (!regex) return ''
		// DevTools sends an escaped URL regex; recover a best-effort plain URL.
		let url = regex.replace(/\\(.)/g, '$1')
		// Strip anchors: ^ at start, $ at end.
		url = url.replace(/^\^/, '').replace(/\$$/, '')
		// Strip alternation suffixes (|branch1|branch2 → keep first branch).
		url = url.replace(/\|.*$/, '')
		return url
	}

	private addBreakpoint(breakpoint: CdpBreakpoint): string {
		const id = `bp-${this.nextBpId++}`
		this.cdpBreakpoints.set(id, breakpoint)
		if (this.breakpointsActive) this.syncNativeBreakpoints()
		return id
	}

	private syncNativeBreakpoints(): void {
		const needed = new Map<string, NativeBreakpoint>()
		for (const bp of this.cdpBreakpoints.values()) {
			const add = (url: string) => {
				const key = bp.line + ':' + url
				const entry = needed.get(key)
				if (!entry) needed.set(key, { url, line: bp.line, col: bp.col })
				else if (entry.col !== bp.col) entry.col = undefined
			}
			if (bp.url) add(bp.url)
			if (bp.matchUrl && bp.matchUrl !== bp.url) add(bp.matchUrl)
			for (const scriptId of bp.scripts) {
				const script = this.knownScripts.get(scriptId)
				if (script) for (const path of script.paths) add(path)
			}
		}
		for (const [key, bp] of this.nativeBreakpoints) {
			if (needed.has(key)) continue
			this.nativeBreakpoints.delete(key)
			this.rpc.call('removeBreakpoint', { url: bp.url, line: bp.line }).catch((error: unknown) => {
				if (!this.nativeBreakpoints.has(key)) this.nativeBreakpoints.set(key, bp)
				log.debug('debug', () => `removeBreakpoint ${bp.url}:${bp.line} failed: ${error}`)
			})
		}
		if (!this.breakpointsActive) return
		for (const [key, bp] of needed) {
			const installed = this.nativeBreakpoints.get(key)
			if (installed && installed.col === bp.col) continue
			this.installNativeBreakpoint(bp).catch((error: unknown) => {
				log.debug('debug', () => `addBreakpoint ${bp.url}:${bp.line} failed: ${error}`)
			})
		}
	}

	private async installNativeBreakpoint(bp: NativeBreakpoint): Promise<void> {
		const key = bp.line + ':' + bp.url
		const previous = this.nativeBreakpoints.get(key)
		this.nativeBreakpoints.set(key, bp)
		try {
			await this.rpc.call('addBreakpoint', bp)
		} catch (error) {
			if (this.nativeBreakpoints.get(key) === bp) {
				if (previous) this.nativeBreakpoints.set(key, previous)
				else this.nativeBreakpoints.delete(key)
			}
			throw error
		}
	}

	private parseLocation(location: unknown): { scriptId: string; lineNumber: number; columnNumber?: number } {
		if (!isRecord(location)) {
			throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'location' is required")
		}
		const scriptId = typeof location.scriptId === 'string' ? location.scriptId : undefined
		if (!scriptId) throw new CDPError(CdpErrorCode.InvalidParams, "CDP param 'location.scriptId' is required")
		return {
			scriptId,
			lineNumber: location.lineNumber as number,
			columnNumber: location.columnNumber as number,
		}
	}

	setConnected(connected: boolean): void {
		this.connected = connected
		if (connected) return
		// doResume awaits releaseObjectGroup over the pipe, and this path runs when
		// the socket is going away — an orphan rejection is reported as a crash.
		if (this.paused) {
			this.doResume(Step.None, undefined, true).catch((e: unknown) => {
				log.debug('debug', () => `resume on detach failed: ${e instanceof Error ? e.message : String(e)}`)
			})
		}
		this.clearPendingPaused()
		// `enabled` is per-session state in V8, so a reattaching frontend's
		// Debugger.enable must replay the full script tree again.
		this.enabled = false
	}

	setContexts(contexts: readonly ExecutionContextDescription[]): void {
		const next = new Map(contexts.map(context => [context.id, context.uniqueId]))
		let changed = false
		for (const [scriptId, script] of this.knownScripts) {
			const id = script.executionContextId ?? 1
			const previous = this.contexts?.get(id)
			if (id === 1 || (next.has(id) && (previous === undefined || previous === next.get(id)))) continue
			this.knownScripts.delete(scriptId)
			for (const [breakpointId, bp] of this.cdpBreakpoints) {
				if (!bp.scripts.delete(scriptId)) continue
				if (!bp.url) this.cdpBreakpoints.delete(breakpointId)
				changed = true
			}
		}
		this.contexts = next
		if (changed) this.syncNativeBreakpoints()
	}

	onScriptParsed(data: ScriptParsedPayload, revision?: number): void {
		const executionContextId = data.executionContextId ?? 1
		if (executionContextId !== 1 && this.contexts && !this.contexts.has(executionContextId)) return
		const previous = this.knownScripts.get(data.scriptId)
		if (revision !== undefined && previous?.revision !== undefined && revision <= previous.revision) return
		const paths = executionContextId === 1 ? [data.scriptId] : [data.sourcePath || data.url]
		if (data.sourcePath && data.sourcePath !== paths[0]) paths.push(data.sourcePath)
		const aliases = [data.url, ...paths].map(breakpointPath)
		const script: KnownScript = { ...data, revision: revision ?? previous?.revision, executionContextId, paths, aliases }
		this.knownScripts.set(script.scriptId, script)
		if (this.enabled) this.emitScriptParsed(script)
		let changed = false
		for (const [breakpointId, bp] of this.cdpBreakpoints) {
			if (!bp.matchUrl || !aliases.includes(bp.matchUrl) || bp.scripts.has(script.scriptId)) continue
			bp.scripts.add(script.scriptId)
			changed = true
			if (this.enabled) this.event('Debugger.breakpointResolved', {
				breakpointId, location: breakpointLocation(script.scriptId, bp),
			})
		}
		if (changed) this.syncNativeBreakpoints()
	}

	private emitScriptParsed(script: KnownScript): void {
		this.lastScriptParsedAt = Date.now()
		this.event('Debugger.scriptParsed', {
			scriptId: script.scriptId,
			url: script.url,
			startLine: 0,
			startColumn: 0,
			endLine: script.endLine ?? 0,
			endColumn: 0,
			executionContextId: script.executionContextId ?? 1,
			hash: '',
			isModule: script.isModule ?? (!!script.url && !script.url.startsWith('eval:')),
			length: script.length ?? 0,
		})
	}

	onPaused(p: PausedEvent): void {
		this.pauseEpoch++
		log.debug('debug', () => `onPaused: connected=${this.connected} reason=${p.reason} file=${p.hitFilename} line=${p.hitLine} bps=${this.cdpBreakpoints.size}`)
		if (!this.connected) {
			// No DevTools attached — don't strand the worker at a safepoint.
			this.paused = false
			this.rpc.setPaused(false)
			this.rpc.beginResume(Step.None)
			return
		}
		this.paused = true
		this.rpc.setPaused(true)
		this.registerPausedFrameScripts(p)
		const top = p.callFrames?.[0]
		const scriptId = top?.location.scriptId
		const script = this.knownScripts.get(scriptId)
		const hitPath = breakpointPath(p.hitFilename)
		const hitBreakpoints: string[] = []
		for (const [id, bp] of this.cdpBreakpoints) {
			if (bp.line !== p.hitLine) continue
			if (bp.col !== undefined && top?.location.columnNumber !== bp.col - 1) continue
			if (bp.scripts.has(scriptId) || bp.matchUrl === hitPath) {
				hitBreakpoints.push(id)
			}
		}
		if (p.reason === 'breakpoint' && !hitBreakpoints.length && script?.paths.some(path =>
			this.nativeBreakpoints.has(p.hitLine + ':' + path))) {
			void this.doResume(Step.None, undefined, true).catch((error: unknown) => {
				log.debug('debug', () => 'resume outside breakpoint scope failed: ' + error)
			})
			return
		}
		this.pendingPausedEvent = { ...p, hitBreakpoints }
		if (!this.enabled) {
			// Hold until Debugger.enable flushes it, bounded so a frontend that
			// never enables Debugger cannot freeze the debuggee.
			this.armUnenabledPauseTimeout()
			return
		}
		this.flushPendingPausedSoon()
	}

	private registerPausedFrameScripts(paused: PausedEvent): void {
		for (const frame of paused.callFrames ?? []) {
			if (!frame.executionContextId || frame.executionContextId === 1) continue
			if (this.knownScripts.has(frame.location.scriptId) || !isUserFile(frame.sourcePath || frame.url)) continue
			this.onScriptParsed({
				scriptId: frame.location.scriptId,
				url: frame.url,
				sourcePath: frame.sourcePath,
				executionContextId: frame.executionContextId,
				length: 0,
				endLine: frame.location.lineNumber,
			})
		}
	}

	/**
	 * Resume once if a pause is still held with Debugger disabled. Not
	 * doResume(): its pipe await could reject from a timer into an
	 * unhandledrejection.
	 */
	private armUnenabledPauseTimeout(): void {
		if (this.unenabledPauseTimer != null) return
		this.unenabledPauseTimer = timers.setTimeout(() => {
			this.unenabledPauseTimer = null
			if (!this.paused || this.enabled || !this.pendingPausedEvent) return
			log.debug('debug', () => 'onPaused: held pause expired with Debugger still disabled — resuming')
			this.pendingPausedEvent = null
			this.paused = false
			this.rpc.setPaused(false)
			this.rpc.beginResume(Step.None)
		}, UNENABLED_PAUSE_GRACE_MS)
	}

	private clearUnenabledPauseTimeout(): void {
		if (this.unenabledPauseTimer == null) return
		timers.clearTimeout(this.unenabledPauseTimer)
		this.unenabledPauseTimer = null
	}

	private emitPaused(p: PausedEvent & { hitBreakpoints: string[] }): void {
		const reason = p.reason ?? 'other'
		const hitBreakpoints = p.hitBreakpoints
		const callFrames = p.callFrames.map(({ sourcePath, ...frame }) => frame)
		const payload: {
			callFrames: CallFrame[]
			reason: string
			hitBreakpoints: string[]
			data?: PausedEvent['data']
		} = { callFrames, reason, hitBreakpoints }
		if (p.data !== undefined) payload.data = p.data
		this.event('Debugger.paused', payload)
	}

	private flushPendingPausedSoon(): void {
		if (!this.pendingPausedEvent || !this.connected || !this.enabled || this.pendingPausedTimer != null) return
		const waitMs = Math.max(0, INITIAL_PAUSE_SETTLE_MS - (Date.now() - this.lastScriptParsedAt))
		if (waitMs === 0) {
			const pending = this.pendingPausedEvent
			this.pendingPausedEvent = null
			this.emitPaused(pending)
			return
		}
		this.pendingPausedTimer = timers.setTimeout(() => {
			this.pendingPausedTimer = null
			const pending = this.pendingPausedEvent
			this.pendingPausedEvent = null
			if (!pending || !this.connected || !this.enabled || !this.paused) return
			this.emitPaused(pending)
		}, waitMs)
	}

	private clearPendingPaused(): void {
		this.pendingPausedEvent = null
		this.clearUnenabledPauseTimeout()
		if (this.pendingPausedTimer == null) return
		timers.clearTimeout(this.pendingPausedTimer)
		this.pendingPausedTimer = null
	}

	// CDP lineNumber is 0-based; negative or non-integer is InvalidParams.
	private requireLineNumber(lineNumber: unknown): number {
		if (typeof lineNumber !== 'number' || !Number.isInteger(lineNumber) || lineNumber < 0) {
			throw new CDPError(CdpErrorCode.InvalidParams, `Invalid breakpoint lineNumber: ${String(lineNumber)}`)
		}
		return lineNumber
	}
}
