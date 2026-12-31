/**
 * Main-thread inspection RPC handlers; lifecycle handlers live in Inspector.
 */

import { native } from '../shared/native'
import { CDPError, CdpErrorCode } from '../shared/errors'
import type { GetPropertiesResponse, RemoteObject } from '../shared/cdp'
import type { RpcHandlerTable } from '../transport/main-endpoint'
import type { Serializer } from './remote-object'
import type { Evaluator } from './evaluator'
import type { Hooks } from './hooks'
import type { PauseController } from './pause-controller'
import type { InspectorContextRegistry } from './context-registry'

const engine = import.meta.use('engine')
const os = import.meta.use('os')

export function createRpcHandlers(
	serializer: Serializer,
	evaluator: Evaluator,
	hooks: Hooks,
	pauseController: PauseController,
	contexts?: InspectorContextRegistry,
): RpcHandlerTable {
	return {
		getScriptSource: ({ scriptId }) => {
			const scoped = hooks.contextScript(scriptId)
			if (!scoped) {
				if (scriptId.startsWith('cno-context:')) throw new CDPError(CdpErrorCode.ServerError, 'Unknown context script')
				return { scriptSource: hooks.getScriptSource(scriptId) }
			}
			const context = contexts?.select({ contextId: scoped.executionContextId })
			const source = context?.getScriptSource ? context.getScriptSource(scoped.sourcePath) : scoped.source
			if (source === undefined) throw new CDPError(CdpErrorCode.ServerError, 'Script source unavailable in this context')
			const publish = (scriptSource: string) => {
				if (context) contexts!.assertLive(context)
				return { scriptSource }
			}
			return typeof source === 'string' ? publish(source) : Promise.resolve(source).then(publish)
		},
		evaluate: (q) => q.paused
			? evaluator.evaluateSync(q, q.callFrameId === undefined ? undefined : pauseController.frame(q.callFrameId))
			: evaluator.evaluate(q),
		callFunctionOn: (q) => q.paused ? evaluator.callFunctionOnSync(q) : evaluator.callFunctionOn(q),
		awaitPromise: (q) => q.paused ? evaluator.awaitPromiseSync() : evaluator.awaitPromise(q),
		compileScript: (q) => evaluator.compileScript(q),
		runScript: (q) => q.paused ? evaluator.runScriptSync(q) : evaluator.runScript(q),
		globalLexicalScopeNames: (q) => {
			const context = contexts?.select(q)
			if (context) {
				const result = context.globalLexicalScopeNames?.() ?? []
				const publish = (names: string[]) => {
					contexts!.assertLive(context)
					return { names }
				}
				return Array.isArray(result) ? publish(result) : Promise.resolve(result).then(publish)
			}
			return { names: Object.keys(engine.getGlobalLexVar()) }
		},

		getProperties: (q) => {
			const context = contexts?.contextForObject(q.objectId)
			if (context) {
				if (!context.getProperties) {
					throw new CDPError(CdpErrorCode.ServerError, 'getProperties is not supported by this execution context')
				}
				const objectGroup = q.objectGroup ?? contexts!.groupOf(q.objectId)
				const properties = context.getProperties(q.objectId, {
					ownProperties: q.ownProperties,
					accessorPropertiesOnly: q.accessorPropertiesOnly,
					generatePreview: q.generatePreview,
					objectGroup,
				})
				if (properties && typeof properties === 'object' && typeof Reflect.get(properties, 'then') === 'function') {
					return Promise.resolve(properties).then((value) => {
						contexts!.assertLive(context)
						if (contexts!.contextForObject(q.objectId) !== context) {
							for (const descriptor of [...value.result, ...value.internalProperties ?? []]) {
								for (const object of [descriptor.symbol, descriptor.value, descriptor.get, descriptor.set]) {
									if (object?.objectId) contexts!.releaseObject(object.objectId)
								}
							}
							throw new CDPError(CdpErrorCode.ServerError, 'Could not find object with given id')
						}
						return value
					})
				}
				contexts!.assertLive(context)
				return properties as GetPropertiesResponse
			}
			if (!serializer.has(q.objectId)) throw new CDPError(CdpErrorCode.ServerError, 'Could not find object with given id')
			const group = q.objectGroup ?? serializer.groupOf(q.objectId) ?? 'runtime'
			return serializer.getProperties(q.objectId, group, q.accessorPropertiesOnly, q.ownProperties)
		},
		queryObjects: (q) => {
			const context = contexts?.contextForObject(q.prototypeObjectId)
			const group = q.objectGroup ?? contexts?.groupOf(q.prototypeObjectId) ?? serializer.groupOf(q.prototypeObjectId) ?? 'runtime'
			if (context) {
				const registry = contexts!
				if (!context.queryObjects) throw new CDPError(CdpErrorCode.ServerError, 'queryObjects is not supported by this execution context')
				const result = context.queryObjects(q.prototypeObjectId, group)
				const publish = (object: RemoteObject) => {
					registry.assertLive(context)
					if (object.objectId && (registry.contextForObject(object.objectId) !== context || registry.groupOf(object.objectId) !== group)) {
						throw new CDPError(CdpErrorCode.ServerError, 'Query result was released before delivery')
					}
					return { objects: object }
				}
				return result && typeof result === 'object' && typeof Reflect.get(result, 'then') === 'function'
					? Promise.resolve(result as PromiseLike<RemoteObject>).then(publish)
					: publish(result as RemoteObject)
			}
			if (q.prototypeObjectId.startsWith('cno.ctx.')) {
				throw new CDPError(CdpErrorCode.ServerError, 'Cannot find object with given prototype id')
			}
			if (!serializer.has(q.prototypeObjectId)) throw new CDPError(CdpErrorCode.ServerError, 'Cannot find object with given prototype id')
			return { objects: serializer.queryObjects(q.prototypeObjectId, group) }
		},
		releaseObject: (q) => {
			if (!contexts?.releaseObject(q.objectId)) serializer.release(q.objectId)
			return {}
		},
		releaseObjectGroup: (q) => {
			const group = q.objectGroup ?? q.groupName ?? 'runtime'
			contexts?.releaseObjectGroup(group)
			serializer.releaseGroup(group)
			return {}
		},
		setVariableValue: (q) => {
			const frame = pauseController.frame(q.callFrameId)
			if (!Number.isInteger(q.scopeNumber) || q.scopeNumber < 0 || q.scopeNumber >= frame.scopeCount) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'Invalid scope number')
			}
			const scope = q.scopeNumber === frame.scopeCount - 1 ? 2 : q.scopeNumber
			const value = evaluator.resolveArgument(q.newValue, frame.context)
			native.setVariable(native.getStackDepth() - frame.depth, q.variableName, value, scope)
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
			hooks.installBinding(q.name, q)
			return {}
		},
		removeBinding: (q) => {
			hooks.removeBinding(q.name, q.connectionId, q.bindingGeneration)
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
