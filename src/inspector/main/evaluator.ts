/** Evaluation and script compilation for Runtime/Debugger CDP entry points. */

import { native } from '../shared/native'
import type { PausedFrame } from './pause-controller'
import { primitiveRemoteObject, safeString } from '../shared/cdp'
import type {
	CompileScriptResponse,
	EvaluateResponse,
	ExceptionDetails,
	RpcCallArgument,
} from '../shared/cdp'
import type { RpcParams } from '../shared/rpc-contract'
import type { Serializer } from './remote-object'
import type { InspectorContextRecord, InspectorContextRegistry } from './context-registry'

const engine = import.meta.use('engine')
const nativeConsole = import.meta.use('console')
let nextCompiledScriptId = 0

function isThenable(v: unknown): v is PromiseLike<unknown> {
	return typeof v === 'object' && v !== null && typeof Reflect.get(v, 'then') === 'function'
}

function unwrapEvalResult(v: unknown): unknown {
	if (v && typeof v === 'object' && 'value' in v) return Reflect.get(v, 'value')
	return v
}

async function evalWithCompletion(expression: string, sourceURL = '<devtools>'): Promise<{ value: unknown }> {
	const flags = engine.EVAL_ASYNC | engine.EVAL_NEW_BACKTRACE | engine.EVAL_COMPILE_ONLY
	let compiled: unknown
	try {
		compiled = engine.eval(`(${expression})`, sourceURL, flags)
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		compiled = engine.eval(expression, sourceURL, flags)
	}
	return engine.evalCompiled<{ value: unknown }>(compiled)
}

export class Evaluator {
	private readonly compiledScripts = new Map<string, {
		mod?: CModuleEngine.Module
		run?: () => unknown | PromiseLike<unknown>
		context?: InspectorContextRecord
		persist: boolean
	}>()
	/** CDP never releases scripts, so bound the number of pinned engine modules. */
	private static readonly MAX_COMPILED_SCRIPTS = 256

	constructor(
		private readonly serializer: Serializer,
		private readonly contexts?: InspectorContextRegistry,
	) {}

	disposeContext(id: number): void {
		for (const [scriptId, entry] of this.compiledScripts) {
			if (entry.context?.id === id) this.compiledScripts.delete(scriptId)
		}
	}

	evaluateSync(q: RpcParams['evaluate'], frame?: PausedFrame): EvaluateResponse {
		const group = q.objectGroup ?? (frame ? 'backtrace' : 'runtime')
		const context = frame ? frame.context : this.contexts?.select(q)
		const depth = frame ? native.getStackDepth() - frame.depth : 0
		try {
			const value = frame
				? native.evalInFrame(depth, q.expression)
				: context
					? context.evaluate(q.expression, '<devtools>')
					: native.evalInContext(native.getContextId(), q.expression, '<devtools>')
			if (q.awaitPromise && isThenable(value)) {
				void Promise.resolve(value).catch(() => {})
				throw new Error('Cannot await a promise while paused')
			}
			return context ? this.contextResult(context, value, group, q) : this.result(value, group, q)
		} catch (error) {
			return this.errorResult(error, context?.id, context ?? undefined, group)
		}
	}

	async evaluate(q: RpcParams['evaluate']): Promise<EvaluateResponse> {
		const group = q.objectGroup ?? 'runtime'
		const context = this.contexts?.select(q)
		if (context) return this.evaluateContext(context, q, group)
		try {
			let val = (await evalWithCompletion(q.expression)).value
			if (q.awaitPromise && isThenable(val)) val = await val
			return this.result(val, group, q)
		} catch (e) {
			return this.errorResult(e)
		}
	}

	async callFunctionOn(q: RpcParams['callFunctionOn']): Promise<EvaluateResponse> {
		const group = q.objectGroup ?? this.groupFromObject(q.objectId) ?? 'runtime'
		const selectedContext = this.contexts?.select(q)
		const objectContext = q.objectId ? this.contexts?.contextForObject(q.objectId) : null
		if (selectedContext && objectContext && selectedContext !== objectContext) {
			return this.errorResult(new Error('objectId belongs to another execution context'), selectedContext.id)
		}
		if (q.objectId && selectedContext && !objectContext) {
			return this.errorResult(new Error('objectId belongs to the default execution context'), selectedContext.id)
		}
		if (q.objectId && !selectedContext && this.hasContextSelector(q) && objectContext) {
			return this.errorResult(new Error('objectId belongs to another execution context'), objectContext.id)
		}
		const context = selectedContext ?? objectContext
		if (context) {
			if (!context.callFunctionOn) return this.errorResult(new Error('callFunctionOn is not supported by this execution context'), context.id, context)
			try {
				const args = (q.arguments ?? []).map((argument) => this.resolveArgument(argument, context))
				let value = context.callFunctionOn(q.functionDeclaration, q.objectId, args)
				if (q.awaitPromise && isThenable(value)) value = await value
				return this.contextResult(context, value, group, q)
			} catch (error) {
				return this.errorResult(error, context.id, context)
			}
		}
		try {
			const target = this.resolveReceiver(q.objectId)
			const args = (q.arguments ?? []).map((a) => this.resolveArgument(a))
			const fn = (await evalWithCompletion(`(${q.functionDeclaration})`)).value
			if (typeof fn !== 'function') throw new TypeError('callFunctionOn: declaration is not a function')
			let val: unknown = Reflect.apply(fn, target, args)
			if (q.awaitPromise && isThenable(val)) val = await val
			return this.result(val, group, q)
		} catch (e) {
			return this.errorResult(e)
		}
	}

	callFunctionOnSync(q: RpcParams['callFunctionOn']): EvaluateResponse {
		const group = q.objectGroup ?? this.groupFromObject(q.objectId) ?? 'runtime'
		const selectedContext = this.contexts?.select(q)
		const objectContext = q.objectId ? this.contexts?.contextForObject(q.objectId) : null
		if (selectedContext && objectContext && selectedContext !== objectContext) {
			return this.errorResult(new Error('objectId belongs to another execution context'), selectedContext.id)
		}
		if (q.objectId && selectedContext && !objectContext) {
			return this.errorResult(new Error('objectId belongs to the default execution context'), selectedContext.id)
		}
		if (q.objectId && !selectedContext && this.hasContextSelector(q) && objectContext) {
			return this.errorResult(new Error('objectId belongs to another execution context'), objectContext.id)
		}
		const context = selectedContext ?? objectContext
		if (context) {
			if (!context.callFunctionOn) return this.errorResult(new Error('callFunctionOn is not supported while paused in a registered execution context'), context.id, context)
			try {
				const args = (q.arguments ?? []).map((argument) => this.resolveArgument(argument, context))
				const value = context.callFunctionOn(q.functionDeclaration, q.objectId, args)
				if (q.awaitPromise && isThenable(value)) {
					void Promise.resolve(value).catch(() => {})
					throw new Error('Cannot await a promise while paused')
				}
				return this.contextResult(context, value, group, q)
			} catch (error) {
				return this.errorResult(error, context.id, context)
			}
		}
		try {
			const target = this.resolveReceiver(q.objectId)
			const args = (q.arguments ?? []).map((a) => this.resolveArgument(a))
			const factory = engine.eval<unknown>(`(${q.functionDeclaration})`, '<devtools>', engine.EVAL_NEW_BACKTRACE)
			const fn = unwrapEvalResult(factory)
			if (typeof fn !== 'function') throw new TypeError('callFunctionOn: declaration is not a function')
			let val: unknown = Reflect.apply(fn, target, args)
			return this.result(val, group, q)
		} catch (e) {
			return this.errorResult(e)
		}
	}

	async awaitPromise(q: RpcParams['awaitPromise']): Promise<EvaluateResponse> {
		const group = q.objectGroup ?? this.groupFromObject(q.promiseObjectId) ?? 'runtime'
		const context = this.contexts?.contextForObject(q.promiseObjectId)
		if (context) {
			if (!context.awaitPromise) return this.errorResult(new Error('awaitPromise is not supported by this execution context'), context.id, context)
			try {
				const value = await context.awaitPromise(q.promiseObjectId)
				return this.contextResult(context, value, group, q)
			} catch (error) {
				return this.errorResult(error, context.id, context)
			}
		}
		try {
			const promise = this.serializer.resolve(q.promiseObjectId)
			if (!isThenable(promise)) {
				throw new TypeError('awaitPromise: objectId does not resolve to a Promise')
			}
			const val = await promise
			return this.result(val, group, q)
		} catch (e) {
			return this.errorResult(e)
		}
	}

	awaitPromiseSync(): EvaluateResponse {
		return this.errorResult(new Error('Cannot await promise while paused'))
	}

	private groupFromObject(objectId?: string): string | undefined {
		return objectId ? this.contexts?.groupOf(objectId) ?? this.serializer.groupOf(objectId) : undefined
	}

	private hasContextSelector(q: { contextId?: number; uniqueContextId?: string }): boolean {
		return q.contextId !== undefined || q.uniqueContextId !== undefined
	}

	/**
	 * An unknown objectId is an error, as node answers. `has()` distinguishes
	 * "not in the store" from "stored value IS undefined".
	 */
	private resolveReceiver(objectId?: string): unknown {
		if (!objectId) return undefined
		if (!this.serializer.has(objectId)) {
			throw new Error('Could not find object with given id')
		}
		return this.serializer.resolve(objectId)
	}

	compileScript(q: RpcParams['compileScript']): CompileScriptResponse | Promise<CompileScriptResponse> {
		const sourceURL = q.sourceURL || '<compiled>'
		const context = this.contexts?.select(q)
		if (context) {
			if (!context.compile) return { exceptionDetails: compileError(new Error('compileScript is not supported by this execution context'), context.id) }
			try {
				const compiled = context.compile(q.expression, sourceURL)
				const publish = (value: unknown): CompileScriptResponse => {
					if (!this.contexts?.isLive(context)) return { exceptionDetails: compileError(new Error('Execution context is gone'), context.id) }
					const run = typeof value === 'function'
						? () => Reflect.apply(value, undefined, [])
						: () => value
					const scriptId = 'script:' + (++nextCompiledScriptId)
					this.evictCompiledScript()
					this.compiledScripts.set(scriptId, { run, context, persist: !!q.persistScript })
					return { scriptId }
				}
				return isThenable(compiled)
					? Promise.resolve(compiled).then(publish, (error) => ({ exceptionDetails: compileError(error, context.id) }))
					: publish(compiled)
			} catch (error) {
				return { exceptionDetails: compileError(error, context.id) }
			}
		}
		try {
			// The completion value must be reachable after eval(); a statement body
			// fails to compile, which is accepted (DevTools uses Runtime.evaluate).
			const mod = new engine.Module(`export default (${q.expression})`, sourceURL)
			// sourceURL is caller-controlled and often reused — never key on it.
			const scriptId = `script:${++nextCompiledScriptId}`
			// Evict oldest-first at the cap; the displaced id then answers the same
			// "unknown scriptId" error DevTools already handles for a stale id.
			if (this.compiledScripts.size >= Evaluator.MAX_COMPILED_SCRIPTS) {
				const oldest = this.compiledScripts.keys().next().value
				if (oldest !== undefined) this.compiledScripts.delete(oldest)
			}
			this.compiledScripts.set(scriptId, { mod, persist: !!q.persistScript })
			return { scriptId }
		} catch (e) {
			return { exceptionDetails: compileError(e) }
		}
	}

	async runScript(q: RpcParams['runScript']): Promise<EvaluateResponse> {
		const group = q.objectGroup ?? 'runtime'
		const entry = this.compiledScripts.get(q.scriptId)
		const selectedContext = this.contexts?.select(q)
		if (entry?.context && this.hasContextSelector(q) && entry.context !== selectedContext) {
			return this.errorResult(
				new Error('script belongs to another execution context'),
				selectedContext?.id ?? entry.context.id,
			)
		}
		if (!entry?.context && selectedContext) {
			return this.errorResult(new Error('script belongs to the default execution context'), selectedContext.id)
		}
		if (entry?.context && !this.contexts?.isLive(entry.context)) {
			return this.errorResult(new Error('execution context for script is gone'), entry.context.id)
		}
		if (!entry) return this.errorResult(new Error(`unknown scriptId: ${q.scriptId}`))
		try {
			if (entry.run) {
				let val = entry.run()
				if (q.awaitPromise && isThenable(val)) val = await val
				if (!entry.persist) this.compiledScripts.delete(q.scriptId)
				return this.contextResult(entry.context!, val, group, q)
			}
			if (!entry.mod) return this.errorResult(new Error('compiled script has no executable body'))
			// No evalTracked: this raw engine.Module is not in esmCache, so nothing
			// can re-enter it mid-evaluation.
			await entry.mod.eval()
			let val = entry.mod.namespace.default
			// Without this a promise-valued script answers the Promise itself, which
			// under returnByValue serialises to `{}` — silently wrong, not an error.
			if (q.awaitPromise && isThenable(val)) val = await val
			if (!entry.persist) this.compiledScripts.delete(q.scriptId)
			return this.result(val, group, q)
		} catch (e) {
			return this.errorResult(e, entry.context?.id, entry.context)
		}
	}

	runScriptSync(q: RpcParams['runScript']): EvaluateResponse {
		const context = this.contexts?.select(q)
		const entry = this.compiledScripts.get(q.scriptId)
		if (entry?.context && this.hasContextSelector(q) && entry.context !== context) {
			return this.errorResult(new Error('script belongs to another execution context'), context?.id ?? entry.context.id)
		}
		if (!entry?.context && context) {
			return this.errorResult(new Error('script belongs to the default execution context'), context.id)
		}
		if (!entry?.context || !entry.run) return this.errorResult(new Error(`Cannot run script while paused: ${q.scriptId}`))
		const group = q.objectGroup ?? 'runtime'
		try {
			this.contexts!.assertLive(entry.context)
			const value = entry.run()
			if (q.awaitPromise && isThenable(value)) {
				void Promise.resolve(value).catch(() => {})
				throw new Error('Cannot await a promise while paused')
			}
			if (!entry.persist) this.compiledScripts.delete(q.scriptId)
			return this.contextResult(entry.context, value, group, q)
		} catch (error) {
			return this.errorResult(error, entry.context.id, entry.context, group)
		}
	}

	/** Resolve a CDP CallArgument to a real JS value (objectId / unserializable / literal). */
	resolveArgument(a: RpcCallArgument, context?: InspectorContextRecord | null): unknown {
		if (a.objectId !== undefined) {
			const owner = this.contexts?.contextForObject(a.objectId) ?? null
			if (owner !== (context ?? null)) throw new Error('objectId belongs to another execution context')
			if (!owner) {
				if (!this.serializer.has(a.objectId)) throw new Error('Could not find object with given id')
				return this.serializer.resolve(a.objectId)
			}
			const value = owner.resolveObject?.(a.objectId)
			this.contexts!.assertLive(owner)
			if (value === undefined) throw new Error('Could not find object with given id')
			return value
		}
		if (a.unserializableValue !== undefined) {
			const u = a.unserializableValue
			if (u === 'Infinity') return Infinity
			if (u === '-Infinity') return -Infinity
			if (u === '-0') return -0
			if (u === 'NaN') return NaN
			if (u.endsWith('n')) {
				try {
					return BigInt(u.slice(0, -1))
				} catch {
					return undefined
				}
			}
			// Unknown unserializable value — warn and return undefined.
			nativeConsole.warn(`unknown unserializableValue: ${u}`)
			return undefined
		}
		if (context?.nativeContextId !== undefined && a.value !== null && typeof a.value === 'object') {
			const value = native.parseInContext(context.nativeContextId, JSON.stringify(a.value))
			this.contexts!.assertLive(context)
			return value
		}
		return a.value
	}

	private errorResult(e: unknown, executionContextId?: number, context?: InspectorContextRecord, group = 'runtime'): EvaluateResponse {
		const message = exceptionMessage(e)
		const thrown = Error.isError(e) ? e : new Error(message)
		let exception
		try {
			if (context) this.contexts!.assertLive(context)
			exception = context
				? this.contexts!.trackObject(context, context.remoteObject!(thrown, group), group)
				: this.serializer.serialize(thrown, group, { preview: true })
		} catch {
			exception = { type: 'object' as const, subtype: 'error', description: message }
		}
		return {
			result: exception,
			exceptionDetails: { executionContextId, text: message, exceptionId: 1, lineNumber: 0, columnNumber: 0, exception },
		}
	}

	private async evaluateContext(
		context: InspectorContextRecord,
		q: RpcParams['evaluate'],
		group: string,
	): Promise<EvaluateResponse> {
		try {
			let value = context.evaluate(q.expression, '<devtools>')
			if (q.awaitPromise && isThenable(value)) value = await value
			return this.contextResult(context, value, group, q)
		} catch (error) {
			return this.errorResult(error, context.id, context)
		}
	}

	private contextResult(
		context: InspectorContextRecord,
		value: unknown,
		group: string,
		options: { returnByValue?: boolean; generatePreview?: boolean },
	): EvaluateResponse {
		this.contexts!.assertLive(context)
		const result = options.returnByValue
			? primitiveRemoteObject(value) ?? { type: 'object', value: jsonSafeValue(value) }
			: this.contexts!.trackObject(
				context,
				context.remoteObject
					? context.remoteObject(value, group)
					: primitiveRemoteObject(value) ?? { type: 'object', description: safeString(value) },
				group,
			)
		this.contexts!.assertLive(context)
		return { result }
	}

	private evictCompiledScript(): void {
		if (this.compiledScripts.size < Evaluator.MAX_COMPILED_SCRIPTS) return
		const oldest = this.compiledScripts.keys().next().value
		if (oldest !== undefined) this.compiledScripts.delete(oldest)
	}

	private result(
		value: unknown,
		group: string,
		options: { returnByValue?: boolean; generatePreview?: boolean },
	): EvaluateResponse {
		const result = options.returnByValue
			? primitiveRemoteObject(value) ?? { type: 'object', value: jsonSafeValue(value) }
			: this.serializer.serialize(value, group, { preview: !!options.generatePreview })
		return { result }
	}
}


function jsonSafeValue(value: unknown): unknown {
	// Path-scoped, not visit-scoped: a value reachable twice via different
	// branches is shared, not circular, and JSON.stringify duplicates it.
	const path = new WeakSet<object>()
	const convert = (v: unknown): unknown => {
		if (typeof v === 'bigint') return `${v}n`
		if (typeof v === 'symbol' || typeof v === 'function') return undefined
		if (v === null || typeof v !== 'object') return v
		if (path.has(v)) return '[Circular]'
		path.add(v)
		try {
			if (Array.isArray(v)) {
				return v.map((item) => {
					const converted = convert(item)
					return converted === undefined ? null : converted
				})
			}
			const out: Record<string, unknown> = {}
			for (const key of Object.keys(v)) {
				const converted = convert(Reflect.get(v, key))
				if (converted !== undefined) out[key] = converted
			}
			return out
		} finally {
			path.delete(v)
		}
	}
	return convert(value)
}

function exceptionMessage(value: unknown): string {
	if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
		try {
			const message = Reflect.get(value, 'message')
			if (typeof message === 'string' && message) return message
		} catch {
			return '<unprintable>'
		}
	}
	return safeString(value)
}

function compileError(e: unknown, executionContextId?: number): ExceptionDetails {
	const message = exceptionMessage(e)
	// Match common error formats: "at line:col", "SyntaxError at :line:col", "file:line:col"
	const m = message.match(/:(\d+)(?::\d+)?(?:\s|$)/)
	const lineNumber = m ? Number(m[1]) : 0
	return { executionContextId, text: message, exceptionId: 1, lineNumber, columnNumber: 0 }
}
