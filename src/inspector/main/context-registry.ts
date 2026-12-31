import { CDPError, CdpErrorCode } from '../shared/errors'
import type { PropertyDescriptor, RemoteObject } from '../shared/cdp'
import type { ContextSelector } from '../shared/rpc-contract'
import type { ExecutionContextDescription } from '../shared/wire'
import { native } from '../shared/native'
import { Serializer } from './remote-object'

/** Host supplied execution context. The callbacks run on the main thread. */
export interface InspectorContextAdapter {
  name: string
  origin: string
  auxData: Record<string, unknown>
  nativeContextId?: number
  evaluate(expression: string, sourceURL: string): unknown | PromiseLike<unknown>
  getScriptSource?(scriptId: string): string | PromiseLike<string>
  compile?(expression: string, sourceURL: string): unknown | PromiseLike<unknown>
  globalLexicalScopeNames?(): string[] | PromiseLike<string[]>
  remoteObject?(value: unknown, objectGroup?: string): RemoteObject
  resolveObject?(objectId: string): unknown
  getProperties?(objectId: string, options?: {
    ownProperties?: boolean
    accessorPropertiesOnly?: boolean
    generatePreview?: boolean
    objectGroup?: string
  }): { result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] } | PromiseLike<{ result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] }>
  callFunctionOn?(functionDeclaration: string, objectId: string | undefined, arguments_: unknown[]): unknown | PromiseLike<unknown>
  awaitPromise?(objectId: string): unknown | PromiseLike<unknown>
  releaseObject?(objectId: string): void | PromiseLike<void>
  releaseObjectGroup?(objectGroup: string): void | PromiseLike<void>
}

export interface InspectorContextRecord extends InspectorContextAdapter {
  readonly id: number
  readonly uniqueId: string
  readonly nativeContextId?: number
  readonly description: ExecutionContextDescription
  dispose(): void
}

const DEFAULT_CONTEXT_ID = 1
const DEFAULT_CONTEXT_UNIQUE_ID = '1'

class ContextObjectStore {
	private readonly serializer = new Serializer()
	private readonly prefix: string

	constructor(contextId: number) {
		this.prefix = 'cno.ctx.' + contextId + ':'
	}

	remoteObject = (value: unknown, objectGroup?: string): RemoteObject => {
		return this.rewrite(this.serializer.serialize(value, objectGroup ?? 'runtime', { preview: true }))
	}

	resolveObject = (objectId: string): unknown => {
		const local = this.localId(objectId)
		return local === null ? undefined : this.serializer.resolve(local)
	}

	getProperties = (objectId: string, options?: {
		ownProperties?: boolean
		accessorPropertiesOnly?: boolean
		generatePreview?: boolean
		objectGroup?: string
	}): { result: PropertyDescriptor[] } => {
		const local = this.localId(objectId)
		if (local === null) return { result: [] }
		const group = options?.objectGroup ?? this.serializer.groupOf(local) ?? 'runtime'
		const result = this.serializer.getProperties(local, group, options?.accessorPropertiesOnly).result
		return { result: result.map((descriptor) => this.rewriteDescriptor(descriptor)) }
	}

	releaseObject = (objectId: string): void => {
		const local = this.localId(objectId)
		if (local !== null) this.serializer.release(local)
	}

	releaseObjectGroup = (objectGroup: string): void => {
		this.serializer.releaseGroup(objectGroup)
	}

	dispose(): void {
		this.serializer.clear()
	}

	private localId(objectId: string): string | null {
		return objectId.startsWith(this.prefix) ? objectId.slice(this.prefix.length) : null
	}

	private rewrite(object: RemoteObject): RemoteObject {
		return object.objectId ? { ...object, objectId: this.prefix + object.objectId } : object
	}

	private rewriteDescriptor(descriptor: PropertyDescriptor): PropertyDescriptor {
		return {
			...descriptor,
			...(descriptor.value ? { value: this.rewrite(descriptor.value) } : {}),
			...(descriptor.get ? { get: this.rewrite(descriptor.get) } : {}),
			...(descriptor.set ? { set: this.rewrite(descriptor.set) } : {}),
		}
	}
}

class ContextObjectNamespace {
	private readonly prefix: string

	constructor(private readonly contextId: number, private readonly adapter: InspectorContextAdapter) {
		this.prefix = 'cno.ctx.' + contextId + ':'
	}

	remoteObject = (value: unknown, objectGroup?: string): RemoteObject =>
		this.wrap(this.adapter.remoteObject!(value, objectGroup))

	resolveObject = (objectId: string): unknown => {
		const raw = this.unwrap(objectId)
		return raw === null ? undefined : this.adapter.resolveObject?.(raw)
	}

	getProperties = (objectId: string, options?: Parameters<NonNullable<InspectorContextAdapter['getProperties']>>[1]) => {
		const raw = this.unwrap(objectId)
		if (raw === null || !this.adapter.getProperties) return { result: [] as PropertyDescriptor[] }
		const result = this.adapter.getProperties(raw, options)
		if (isThenableValue(result)) return Promise.resolve(result).then((value) => this.rewriteProperties(value))
		return this.rewriteProperties(result)
	}

	callFunctionOn = (functionDeclaration: string, objectId: string | undefined, arguments_: unknown[]) =>
		this.adapter.callFunctionOn?.(functionDeclaration, objectId === undefined ? undefined : this.unwrap(objectId) ?? undefined, arguments_)

	awaitPromise = (objectId: string) => {
		const raw = this.unwrap(objectId)
		return raw === null ? undefined : this.adapter.awaitPromise?.(raw)
	}

	releaseObject = (objectId: string) => {
		const raw = this.unwrap(objectId)
		if (raw !== null) return this.adapter.releaseObject?.(raw)
	}

	releaseObjectGroup = (objectGroup: string) => this.adapter.releaseObjectGroup?.(objectGroup)

	private unwrap(objectId: string): string | null {
		return objectId.startsWith(this.prefix) ? objectId.slice(this.prefix.length) : null
	}

	private wrap(object: RemoteObject): RemoteObject {
		return object.objectId ? { ...object, objectId: this.prefix + object.objectId } : object
	}

	private rewriteProperties(properties: { result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] }) {
		const rewrite = (descriptor: PropertyDescriptor): PropertyDescriptor => ({
			...descriptor,
			...(descriptor.value ? { value: this.wrap(descriptor.value) } : {}),
			...(descriptor.get ? { get: this.wrap(descriptor.get) } : {}),
			...(descriptor.set ? { set: this.wrap(descriptor.set) } : {}),
		})
		return {
			...properties,
			result: properties.result.map(rewrite),
			...(properties.internalProperties
				? { internalProperties: properties.internalProperties.map(rewrite) }
				: {}),
		}
	}
}

function isThenableValue(value: unknown): value is PromiseLike<unknown> {
	return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'then') === 'function'
}

/** Owns application contexts and rejects stale or ambiguous selectors. */
export class InspectorContextRegistry {
  private readonly contexts = new Map<number, InspectorContextRecord>()
  private readonly uniqueIds = new Map<string, number>()
  private readonly nativeContexts = new Map<number, InspectorContextRecord>()
  private readonly excluded = new Set<number>()
  private readonly discovered = new Set<number>()
  private readonly objectContexts = new Map<string, number>()
  private readonly objectGroups = new Map<string, string>()
  private nextId = DEFAULT_CONTEXT_ID + 1
  readonly mainNativeId = native.getContextId()

  constructor(
    private readonly onDispose?: (id: number) => void,
    private readonly onReplace?: (previousId: number, id: number) => void,
  ) {
    this.uniqueIds.set(DEFAULT_CONTEXT_UNIQUE_ID, DEFAULT_CONTEXT_ID)
  }

  reconcile(): void {
    const live = new Set(native.getContextIds())
    for (const [id, record] of this.nativeContexts) {
      if (!live.has(id)) record.dispose()
    }
    for (const id of this.excluded) if (!live.has(id)) this.excluded.delete(id)
    for (const nativeContextId of live) {
      if (nativeContextId === this.mainNativeId || this.excluded.has(nativeContextId) || this.nativeContexts.has(nativeContextId)) continue
      const record = this.add({
        name: 'Context ' + nativeContextId,
        origin: '',
        auxData: {},
        nativeContextId,
        evaluate: (expression, sourceURL) => native.evalInContext(nativeContextId, expression, sourceURL),
        globalLexicalScopeNames: () => Object.getOwnPropertyNames(native.getGlobalLexVar(nativeContextId)),
      })
      this.discovered.add(record.id)
    }
  }

  register(adapter: InspectorContextAdapter, requestedUniqueId?: string): InspectorContextRecord {
    const nativeId = adapter.nativeContextId
    if (nativeId !== undefined) {
      if (nativeId === this.mainNativeId || !native.getContextIds().includes(nativeId)) {
        throw new CDPError(CdpErrorCode.InvalidParams, 'nativeContextId must identify a live non-default context')
      }
      const previous = this.nativeContexts.get(nativeId)
      if (previous && !this.discovered.has(previous.id)) {
        throw new CDPError(CdpErrorCode.InvalidParams, 'Native context is already registered: ' + nativeId)
      }
    }
    if (requestedUniqueId && this.uniqueIds.has(requestedUniqueId)) {
      throw new CDPError(CdpErrorCode.InvalidParams, 'Execution context uniqueId is already registered: ' + requestedUniqueId)
    }
    const previous = nativeId === undefined ? undefined : this.nativeContexts.get(nativeId)
    const record = this.add(adapter, requestedUniqueId)
    if (previous) {
      this.onReplace?.(previous.id, record.id)
      previous.dispose()
    }
    if (nativeId !== undefined) this.excluded.delete(nativeId)
    return record
  }

  private add(adapter: InspectorContextAdapter, requestedUniqueId?: string): InspectorContextRecord {
    const nativeContextId = adapter.nativeContextId
    const id = this.nextId++
    let uniqueId = requestedUniqueId || 'cno-context-' + id
    while (this.uniqueIds.has(uniqueId)) uniqueId += '-'
    const localStore = adapter.remoteObject ? null : new ContextObjectStore(id)
    const namespace = localStore ?? new ContextObjectNamespace(id, adapter)
    const releaseObjects = (objects: Iterable<string>, groups: Iterable<string>): void => {
      if (localStore) {
        localStore.dispose()
        return
      }
      const releases = adapter.releaseObject ? objects : groups
      for (const key of releases) {
        try {
          const pending = adapter.releaseObject ? namespace.releaseObject(key) : namespace.releaseObjectGroup(key)
          if (pending) void Promise.resolve(pending).catch(() => {})
        } catch {}
      }
    }
    const effectiveAdapter: InspectorContextAdapter = {
      ...adapter,
      remoteObject: (value, objectGroup = 'runtime') => {
        this.assertLive(record)
        const object = namespace.remoteObject(value, objectGroup)
        if (!this.isLive(record)) {
          releaseObjects(object.objectId ? [object.objectId] : [], object.objectId ? [objectGroup] : [])
          this.assertLive(record)
        }
        return object
      },
      resolveObject: namespace.resolveObject,
      getProperties: localStore || adapter.getProperties ? (objectId, options) => {
        this.assertLive(record)
        const objectGroup = options?.objectGroup ?? this.groupOf(objectId) ?? 'runtime'
        const properties = namespace.getProperties(objectId, options)
        const publish = (value: { result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] }) => {
          if (!this.isLive(record)) {
            const objects = new Set<string>()
            const collect = (descriptor: PropertyDescriptor): void => {
              if (descriptor.value?.objectId) objects.add(descriptor.value.objectId)
              if (descriptor.get?.objectId) objects.add(descriptor.get.objectId)
              if (descriptor.set?.objectId) objects.add(descriptor.set.objectId)
            }
            for (const descriptor of value.result) collect(descriptor)
            for (const descriptor of value.internalProperties ?? []) collect(descriptor)
            releaseObjects(objects, objects.size ? [objectGroup] : [])
            this.assertLive(record)
          }
          return this.trackProperties(record, value, objectGroup)
        }
        return isThenableValue(properties) ? Promise.resolve(properties).then(publish) : publish(properties)
      } : undefined,
      releaseObject: namespace.releaseObject,
      releaseObjectGroup: namespace.releaseObjectGroup,
    }
    if (namespace instanceof ContextObjectNamespace) {
      if (adapter.callFunctionOn) effectiveAdapter.callFunctionOn = namespace.callFunctionOn
      if (adapter.awaitPromise) effectiveAdapter.awaitPromise = namespace.awaitPromise
    } else if (nativeContextId !== undefined) {
      effectiveAdapter.callFunctionOn ??= (declaration, objectId, args) => {
        const receiver = objectId === undefined ? native.evalInContext(nativeContextId, 'this', '<devtools>') : namespace.resolveObject(objectId)
        if (objectId !== undefined && receiver === undefined) throw new Error('Could not find object with given id')
        const fn = native.evalInContext(nativeContextId, '(' + declaration + '\n)', '<devtools>')
        if (typeof fn !== 'function') throw new TypeError('Expected a function declaration')
        return Reflect.apply(fn, receiver, args)
      }
      effectiveAdapter.awaitPromise ??= (objectId) => {
        const promise = namespace.resolveObject(objectId)
        if (!isThenableValue(promise)) throw new TypeError('Expected a Promise')
        return promise
      }
    }
    const description: ExecutionContextDescription = {
      id,
      uniqueId,
      origin: adapter.origin,
      name: adapter.name,
      auxData: { ...adapter.auxData },
    }
    let disposed = false
    const record: InspectorContextRecord = {
      ...effectiveAdapter,
      id,
      uniqueId,
      nativeContextId,
      description,
      dispose: () => {
        if (disposed) return
        disposed = true
        this.contexts.delete(id)
        this.uniqueIds.delete(uniqueId)
        if (nativeContextId !== undefined) {
          if (this.nativeContexts.get(nativeContextId) === record) this.nativeContexts.delete(nativeContextId)
          if (!this.discovered.delete(id)) this.excluded.add(nativeContextId)
        }
        const objects: string[] = []
        const groups = new Set<string>()
        for (const [objectId, contextId] of this.objectContexts) {
          if (contextId === id) {
            objects.push(objectId)
            const group = this.objectGroups.get(objectId)
            if (group !== undefined) groups.add(group)
            this.objectContexts.delete(objectId)
            this.objectGroups.delete(objectId)
          }
        }
        localStore?.dispose()
        try {
          this.onDispose?.(id)
        } finally {
          if (!localStore) releaseObjects(objects, groups)
        }
      },
    }
    this.contexts.set(id, record)
    this.uniqueIds.set(uniqueId, id)
    if (nativeContextId !== undefined) this.nativeContexts.set(nativeContextId, record)
    return record
  }

  list(): ExecutionContextDescription[] {
    return [...this.contexts.values()].map((context) => context.description)
  }

  contextForNativeContext(nativeContextId: number): InspectorContextRecord | null {
    return this.nativeContexts.get(nativeContextId) ?? null
  }

  select(selector: ContextSelector = {}): InspectorContextRecord | null {
    const hasId = selector.contextId !== undefined
    const hasUniqueId = selector.uniqueContextId !== undefined
    if (!hasId && !hasUniqueId) return null
    if (hasId && (!Number.isInteger(selector.contextId) || selector.contextId! < 1)) {
      throw new CDPError(CdpErrorCode.InvalidParams, 'contextId must be a positive integer')
    }
    if (hasUniqueId && (typeof selector.uniqueContextId !== 'string' || selector.uniqueContextId.length === 0)) {
      throw new CDPError(CdpErrorCode.InvalidParams, 'uniqueContextId must be a non-empty string')
    }
    const byId = hasId
      ? selector.contextId === DEFAULT_CONTEXT_ID ? null : this.contexts.get(selector.contextId!) ?? null
      : null
    const uniqueId = hasUniqueId ? selector.uniqueContextId : undefined
    const byUnique = uniqueId === undefined
      ? undefined
      : uniqueId === DEFAULT_CONTEXT_UNIQUE_ID
        ? null
        : this.contexts.get(this.uniqueIds.get(uniqueId) ?? -1) ?? null
    if (hasId && byId === null && selector.contextId !== DEFAULT_CONTEXT_ID) throw this.unknown(selector)
    if (hasUniqueId && byUnique === null && selector.uniqueContextId !== DEFAULT_CONTEXT_UNIQUE_ID) throw this.unknown(selector)
    if (hasId && hasUniqueId) {
      const resolvedUniqueId = selector.contextId === DEFAULT_CONTEXT_ID ? DEFAULT_CONTEXT_UNIQUE_ID : byId!.uniqueId
      if (resolvedUniqueId !== selector.uniqueContextId) {
        throw new CDPError(CdpErrorCode.InvalidParams, 'contextId and uniqueContextId identify different contexts')
      }
    }
    return byId ?? byUnique ?? null
  }

  isLive(record: InspectorContextRecord): boolean {
    return this.contexts.get(record.id) === record
  }

  assertLive(record: InspectorContextRecord): void {
    if (!this.isLive(record)) throw this.unknown({ contextId: record.id })
  }

  matches(
    context: InspectorContextRecord,
    selector: ContextSelector = {},
  ): boolean {
    if (!this.isLive(context)) return false
    const hasId = selector.contextId !== undefined
    const hasUniqueId = selector.uniqueContextId !== undefined
    if (!hasId && !hasUniqueId) return context.auxData.isDefault === true
    if (hasId && (!Number.isInteger(selector.contextId) || selector.contextId !== context.id)) return false
    if (hasUniqueId && (
      typeof selector.uniqueContextId !== 'string'
      || selector.uniqueContextId !== context.uniqueId
    )) return false
    return true
  }

  trackObject(context: InspectorContextRecord, object: RemoteObject, objectGroup = 'runtime'): RemoteObject {
    this.assertLive(context)
    if (object.objectId) {
      const existing = this.objectContexts.get(object.objectId)
      if (existing !== undefined && existing !== context.id) {
        throw new CDPError(CdpErrorCode.InvalidParams, 'Remote object id is already owned by another execution context')
      }
      this.objectContexts.set(object.objectId, context.id)
      this.objectGroups.set(object.objectId, objectGroup)
    }
    return object
  }

  trackProperties(
    context: InspectorContextRecord,
    properties: { result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] },
    objectGroup = 'runtime',
  ): { result: PropertyDescriptor[]; internalProperties?: PropertyDescriptor[] } {
    this.assertLive(context)
    const track = (descriptor: PropertyDescriptor): void => {
      if (descriptor.value) this.trackObject(context, descriptor.value, objectGroup)
      if (descriptor.get) this.trackObject(context, descriptor.get, objectGroup)
      if (descriptor.set) this.trackObject(context, descriptor.set, objectGroup)
    }
    for (const descriptor of properties.result) track(descriptor)
    for (const descriptor of properties.internalProperties ?? []) track(descriptor)
    this.assertLive(context)
    return properties
  }

  groupOf(objectId: string): string | undefined {
    return this.objectGroups.get(objectId)
  }

  releaseObject(objectId: string): boolean {
    const context = this.contextForObject(objectId)
    if (!context) return false
    this.objectContexts.delete(objectId)
    this.objectGroups.delete(objectId)
    try {
      const pending = context.releaseObject?.(objectId)
      if (pending) void Promise.resolve(pending).catch(() => {})
    } catch {}
    return true
  }

  releaseObjectGroup(objectGroup: string): void {
    const contexts = new Set<InspectorContextRecord>()
    for (const [objectId, group] of this.objectGroups) {
      if (group !== objectGroup) continue
      const context = this.contextForObject(objectId)
      if (context) contexts.add(context)
      this.objectContexts.delete(objectId)
      this.objectGroups.delete(objectId)
    }
    for (const context of contexts) {
      try {
        const pending = context.releaseObjectGroup?.(objectGroup)
        if (pending) void Promise.resolve(pending).catch(() => {})
      } catch {}
    }
  }

  contextForObject(objectId: string): InspectorContextRecord | null {
    const contextId = this.objectContexts.get(objectId)
    return contextId === undefined ? null : this.contexts.get(contextId) ?? null
  }

  private unknown(selector: ContextSelector): CDPError {
    const value = selector.contextId !== undefined ? String(selector.contextId) : selector.uniqueContextId
    return new CDPError(CdpErrorCode.InvalidParams, 'Cannot find execution context ' + value)
  }
}

export const DEFAULT_CONTEXT_ID_VALUE = DEFAULT_CONTEXT_ID
export const DEFAULT_CONTEXT_UNIQUE_ID_VALUE = DEFAULT_CONTEXT_UNIQUE_ID
