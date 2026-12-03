/**
 * Main-thread inspection RPC handlers; lifecycle handlers live in Inspector.
 */

import { getMemoryFile } from '../../../cts/src/utils/memfs'
import { FrameOffset, native } from '../shared/native'
import type { RpcHandlerTable } from '../transport/main-endpoint'
import type { Serializer } from './remote-object'
import type { Evaluator } from './evaluator'
import type { Hooks } from './hooks'
import type { PauseController } from './pause-controller'

const engine = import.meta.use('engine')
const fs = import.meta.use('fs')
const os = import.meta.use('os')

function readScriptText(path: string): string {
	try {
		const mem = getMemoryFile(path)
		return engine.decodeString(mem !== undefined ? mem : new Uint8Array(fs.readFile(path)))
	} catch {
		return ''
	}
}

export function createRpcHandlers(
	serializer: Serializer,
	evaluator: Evaluator,
	hooks: Hooks,
	pauseController: PauseController,
): RpcHandlerTable {
	return {
		getScriptSource: (q) => {
			return { scriptSource: readScriptText(hooks.scriptSourcePath(q.scriptId)) }
		},
		evaluate: (q) => q.paused ? evaluator.evaluateSync(q) : evaluator.evaluate(q),
		callFunctionOn: (q) => q.paused ? evaluator.callFunctionOnSync(q) : evaluator.callFunctionOn(q),
		awaitPromise: (q) => q.paused ? evaluator.awaitPromiseSync(q) : evaluator.awaitPromise(q),
		compileScript: (q) => evaluator.compileScript(q),
		runScript: (q) => q.paused ? evaluator.runScriptSync(q) : evaluator.runScript(q),
		globalLexicalScopeNames: () => ({ names: Object.keys(engine.getGlobalLexVar()) }),

		getProperties: (q) => {
			const group = q.objectGroup ?? serializer.groupOf(q.objectId) ?? 'runtime'
			let { result } = serializer.getProperties(q.objectId, group)
			if (q.accessorPropertiesOnly) {
				result = result.filter(p => p.get != null || p.set != null)
			}
			const internalProperties: { name: string; value: unknown }[] = []
			try {
				const obj = serializer.resolve(q.objectId)
				if (obj != null && typeof obj === 'object') {
					const proto = Object.getPrototypeOf(obj)
					if (proto != null) {
						internalProperties.push({
							name: '[[Prototype]]',
							value: serializer.serialize(proto, group, { preview: true }),
						})
					}
				}
			} catch {}
			return { result, internalProperties }
		},
		queryObjects: (q) => {
			const group = q.objectGroup ?? serializer.groupOf(q.prototypeObjectId) ?? 'runtime'
			return { objects: serializer.serialize([], group, { preview: true }) }
		},
		releaseObject: (q) => {
			serializer.release(q.objectId)
			return {}
		},
		releaseObjectGroup: (q) => {
			serializer.releaseGroup(q.objectGroup ?? q.groupName ?? 'runtime')
			return {}
		},
		setVariableValue: (q) => {
			const level = Number(q.callFrameId ?? 0) || 0
			const scope = pauseController.normalizeScope(String(q.callFrameId ?? '0'), q.scopeNumber ?? 0)
			// FrameOffset.PausedSetVariable: service loop only (no evaluateSync).
			native.setVariable(FrameOffset.PausedSetVariable + level, q.variableName, evaluator.resolveArgument(q.newValue), scope)
			return {}
		},

		getHeapUsage: () => {
			const m: CModuleOS.MemoryUsage = os.memoryUsage()
			return {
				usedSize: m['vm.used'],
				totalSize: Math.max(m['vm.used'], m.used),
			}
		},
		getMemoryUsage: () => ({
			runtime: 'QuickJS',
			scope: 'main',
			timestamp: Date.now(),
			memory: os.memoryUsage(),
			referencedHandleCount: os.refHandleCount(),
			inspector: { ...serializer.memoryUsage(), ...hooks.memoryUsage() },
		}),
		collectGarbage: () => {
			engine.gc.run()
			return {}
		},

		addBinding: (q) => {
			hooks.installBinding(q.name)
			return {}
		},
		removeBinding: (q) => {
			hooks.removeBinding(q.name)
			return {}
		},

		fetchInterceptResult: (q) => {
			hooks.resolveIntercept(q.requestId, q.result)
			return {}
		},
		streamResourceContent: (q) => {
			return { bufferedData: hooks.enableStreamingForRequest(q.requestId, q.source) }
		},
	}
}
