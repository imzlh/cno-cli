/** The onBreak safepoint handler: builds CDP frames, emits Paused, then blocks. */

import { log } from '../../../cts/src/utils/log'
import type { CallFrame, PausedEvent, Scope } from '../shared/cdp'
import { remapConsoleFrameDetailed, type SourceMapLookup } from '../shared/console-utils'
import { CDPError, CdpErrorCode } from '../shared/errors'
import { BreakReason, Step, native, type StepCode } from '../shared/native'
import { isUserFile } from '../shared/user-files'
import { WorkerEvent, type HostState } from '../shared/wire'
import type { MainEndpoint } from '../transport/main-endpoint'
import type { InspectorContextRecord, InspectorContextRegistry } from './context-registry'
import type { Serializer } from './remote-object'

const BACKTRACE_GROUP = 'backtrace'
const sourcemap = import.meta.use('sourcemap') as SourceMapLookup
let nextPauseEpoch = 0

export interface PausedFrame {
	depth: number
	context: InspectorContextRecord | null
	scopeCount: number
}

export class PauseController {
	private lastStepMode: StepCode = Step.None
	private readonly frames = new Map<string, PausedFrame>()

	constructor(
		private readonly endpoint: MainEndpoint,
		private readonly serializer: Serializer,
		private readonly isConnected: () => boolean,
		private readonly frameLocation: (file: string, executionContextId: number) => { scriptId: string; url: string },
		private readonly contexts?: InspectorContextRegistry,
		private readonly snapshot?: () => Pick<HostState, 'contexts' | 'contextRevision' | 'scripts'>,
	) {}

	onBreak(reason: number, file: string, func: string, line: number, column: number, thrown?: unknown,
		contextId = native.getContextId(), stackDepth = native.getStackDepth() - 2): number {
		if (!this.isConnected()) return 0
		if (file && !isUserFile(file)) {
			if (reason === BreakReason.Step && this.lastStepMode !== Step.None) native.step(this.lastStepMode)
			return 0
		}
		const epoch = ++nextPauseEpoch
		try {
			this.contexts?.reconcile()
			const snapshot = this.snapshot?.()
			const callFrames: CallFrame[] = []
			for (let depth = stackDepth; depth > 0; depth--) {
				const level = native.getStackDepth() - depth
				let info: ReturnType<typeof native.getFrameInfo>
				try { info = native.getFrameInfo(level) } catch { continue }
				if (!info) continue
				const top = depth === stackDepth && info.contextId === contextId && line > 0 && file
				const sourcePath = top ? file : info.file
				if (!isUserFile(sourcePath)) continue
				const context = this.contexts?.contextForNativeContext(info.contextId) ?? null
				if (!context && this.contexts && info.contextId !== this.contexts.mainNativeId) {
					if (depth === stackDepth) return 0
					continue
				}
				const mapped = remapConsoleFrameDetailed(sourcePath, top ? line : info.line, top ? column : info.column,
					context ? undefined : sourcemap)
				const executionContextId = context?.id ?? 1
				const location = this.frameLocation(mapped.filePath, executionContextId)
				const name = info.func?.name || (top ? func : '')
				const local: Record<string, unknown> = Object.create(null)
				const closure: Record<string, unknown> = Object.create(null)
				let hasClosure = false
				for (const variable of native.getLocalVariables(level)) {
					if (variable.isUninitialized) continue
					if (variable.isClosure) {
						closure[variable.name] = variable.value
						hasClosure = true
					} else if (!Object.hasOwn(local, variable.name)) local[variable.name] = variable.value
				}
				const scopeChain: Scope[] = [
					{ type: 'local', name: name || '(anonymous)', object: this.remoteObject(context, local) },
				]
				if (hasClosure) scopeChain.push({ type: 'closure', object: this.remoteObject(context, closure) })
				scopeChain.push({ type: 'global', object: this.remoteObject(context, info.globalObject) })
				const callFrameId = epoch + ':' + callFrames.length
				const frame: CallFrame = {
					callFrameId, executionContextId, sourcePath, functionName: name, url: location.url, scopeChain,
					location: {
						scriptId: location.scriptId,
						lineNumber: Math.max(0, mapped.lineNumber),
						columnNumber: Math.max(0, mapped.columnNumber),
					},
				}
				try { frame.this = this.remoteObject(context, native.evalInFrame(level, 'this')) } catch {}
				this.frames.set(callFrameId, { depth, context, scopeCount: scopeChain.length })
				callFrames.push(frame)
			}
			const hit = callFrames[0]
			if (!hit) {
				if (reason === BreakReason.Step && this.lastStepMode !== Step.None) native.step(this.lastStepMode)
				return 0
			}
			const payload: PausedEvent = {
				...snapshot,
				callFrames,
				reason: reasonString(reason),
				hitFilename: hit.url,
				hitLine: hit.location.lineNumber + 1,
				data: reason === BreakReason.Exception ? this.remoteObject(this.frame(hit.callFrameId).context, thrown) : undefined,
			}
			if (this.endpoint.emit(WorkerEvent.Paused, payload) === false) return 0
			this.lastStepMode = this.endpoint.serviceWhilePaused()
			if (this.lastStepMode !== Step.None) native.step(this.lastStepMode)
		} catch (error) {
			log.debug('debug', () => 'Skipped inspector pause: ' + error)
		} finally {
			this.frames.clear()
			this.serializer.releaseGroup(BACKTRACE_GROUP)
			this.contexts?.releaseObjectGroup(BACKTRACE_GROUP)
		}
		return 0
	}

	frame(id: string): PausedFrame {
		const frame = this.frames.get(id)
		if (!frame || (frame.context && !this.contexts?.isLive(frame.context))) {
			throw new CDPError(CdpErrorCode.ServerError, 'Could not find call frame with given id')
		}
		return frame
	}

	private remoteObject(context: InspectorContextRecord | null, value: unknown) {
		if (!context) return this.serializer.serialize(value, BACKTRACE_GROUP)
		const object = context.remoteObject!(value, BACKTRACE_GROUP)
		return this.contexts!.trackObject(context, object, BACKTRACE_GROUP)
	}
}

function reasonString(reason: number): string {
	switch (reason) {
		case BreakReason.Exception:
			return 'exception'
		case BreakReason.Step:
			return 'step'
		case BreakReason.Interrupt:
			return 'debugCommand'
		case BreakReason.Debugger:
			return 'other'
		default:
			return 'breakpoint'
	}
}
