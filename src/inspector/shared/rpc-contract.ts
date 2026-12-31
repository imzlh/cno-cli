/**
 * Worker↔main RPC: method set, parameter shapes and transport, colocated so a
 * method cannot travel over the wrong wire.
 */

import type { RpcCallArgument } from './cdp'
import type { InterceptResult } from '../../../cno/src/utils/network-hooks'

export type PauseOnExceptionsState = 'none' | 'caught' | 'uncaught' | 'all'

export interface ContextSelector {
	contextId?: number
	uniqueContextId?: string
}

// ── parameter shapes (one entry per method) ────────────────────────────────
export interface RpcParams {
	// lifecycle (pipe)
	ready: { wsUrl?: string }
	setConnected: { connected: boolean; connectionId?: number }
	runtimeReady: Record<string, never>
	workerError: { message: string; stack?: string; phase?: string }

	// inspect (pipe while running, channel while paused)
	getScriptSource: { scriptId: string }
	domainCommand: {
		domainId: number
		method: string
		params: Record<string, unknown>
		connectionId: number
		sessionId?: string
		paused: boolean
	}
	evaluate: ContextSelector & {
		expression: string
		callFrameId?: string
		objectGroup?: string
		generatePreview?: boolean
		returnByValue?: boolean
		throwOnSideEffect?: boolean
		awaitPromise?: boolean
		paused?: boolean
	}
	getProperties: {
		objectId: string
		ownProperties?: boolean
		accessorPropertiesOnly?: boolean
		generatePreview?: boolean
		objectGroup?: string
	}
	callFunctionOn: ContextSelector & {
		objectId?: string
		functionDeclaration: string
		arguments?: RpcCallArgument[]
		awaitPromise?: boolean
		returnByValue?: boolean
		generatePreview?: boolean
		objectGroup?: string
		throwOnSideEffect?: boolean
		paused?: boolean
	}
	awaitPromise: {
		promiseObjectId: string
		returnByValue?: boolean
		generatePreview?: boolean
		objectGroup?: string
		paused?: boolean
	}
	queryObjects: { prototypeObjectId: string; objectGroup?: string }
	setVariableValue: {
		scopeNumber: number
		variableName: string
		newValue: RpcCallArgument
		callFrameId: string
	}
	compileScript: ContextSelector & { expression: string; sourceURL?: string; persistScript?: boolean }
	runScript: ContextSelector & { scriptId: string; objectGroup?: string; returnByValue?: boolean; generatePreview?: boolean; awaitPromise?: boolean; paused?: boolean }
	releaseObject: { objectId: string }
	releaseObjectGroup: { objectGroup?: string; groupName?: string }
	globalLexicalScopeNames: ContextSelector
	getHeapUsage: Record<string, never>
	getMemoryUsage: Record<string, never>
	collectGarbage: Record<string, never>
	addBinding: {
		name: string
		executionContextId?: number
		executionContextName?: string
		connectionId?: number
		bindingGeneration?: number
	}
	removeBinding: { name: string; connectionId?: number; bindingGeneration?: number }
	fetchInterceptResult: { requestId: string; result: InterceptResult | null }
	streamResourceContent: { requestId: string; source: 'fetch' | 'serve' }

	// control (channel; valid running or paused)
	addBreakpoint: { url: string; line: number; col?: number }
	removeBreakpoint: { url: string; line: number }
	setBreakpointsActive: { active: boolean }
	setExceptionBreakpoint: { state: PauseOnExceptionsState }
}

/** Every RPC method name, derived from the param table so the two never drift. */
export type RpcMethod = keyof RpcParams

// ── transport routing ────────────────────────────────────────────
export type RpcTransport = 'inspect' | 'lifecycle' | 'control'

export const RPC_TRANSPORT: Record<RpcMethod, RpcTransport> = {
	ready: 'lifecycle',
	setConnected: 'lifecycle',
	runtimeReady: 'lifecycle',
	workerError: 'lifecycle',

	domainCommand: 'inspect',
	getScriptSource: 'inspect',
	evaluate: 'inspect',
	getProperties: 'inspect',
	callFunctionOn: 'inspect',
	awaitPromise: 'inspect',
	queryObjects: 'inspect',
	setVariableValue: 'inspect',
	compileScript: 'inspect',
	runScript: 'inspect',
	releaseObject: 'inspect',
	releaseObjectGroup: 'inspect',
	globalLexicalScopeNames: 'inspect',
	getHeapUsage: 'inspect',
	getMemoryUsage: 'inspect',
	collectGarbage: 'inspect',
	addBinding: 'inspect',
	removeBinding: 'inspect',
	fetchInterceptResult: 'inspect',
	streamResourceContent: 'inspect',

	addBreakpoint: 'control',
	removeBreakpoint: 'control',
	setBreakpointsActive: 'control',
	setExceptionBreakpoint: 'control',
}

/** True when a string is one of the shared RPC method names. */
export function isRpcMethod(method: string): method is RpcMethod {
	return Object.prototype.hasOwnProperty.call(RPC_TRANSPORT, method)
}
