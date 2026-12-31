import { CDPError, CdpErrorCode } from '../shared/errors'
import type { PropertyDescriptor, RemoteObject } from '../shared/cdp'
import type { ContextSelector } from '../shared/rpc-contract'
import type { ExecutionContextDescription } from '../shared/wire'
import { Serializer } from './remote-object'

/** Host supplied execution context. The callbacks run on the main thread. */
export interface InspectorContextAdapter {
  name: string
  origin: string
  auxData: Record<string, unknown>
  evaluate(expression: string, sourceURL: string): unknown | PromiseLike<unknown>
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
  private readonly objectContexts = new Map<string, number>()
  private readonly objectGroups = new Map<string, string>()
  private nextId = DEFAULT_CONTEXT_ID + 1

  constructor() {
    this.uniqueIds.set(DEFAULT_CONTEXT_UNIQUE_ID, DEFAULT_CONTEXT_ID)
  }

  register(adapter: InspectorContextAdapter, requestedUniqueId?: string): InspectorContextRecord {
    const id = this.nextId++
    const uniqueId = requestedUniqueId || 'cno-context-' + id
    if (uniqueId === DEFAULT_CONTEXT_UNIQUE_ID || this.uniqueIds.has(uniqueId)) {
      throw new CDPError(CdpErrorCode.InvalidParams, 'Execution context uniqueId is already registered: ' + uniqueId)
    }
    const hasObjectCallbacks = !!(
      adapter.remoteObject || adapter.resolveObject || adapter.getProperties
      || adapter.callFunctionOn || adapter.awaitPromise
    )
    const localStore = hasObjectCallbacks ? null : new ContextObjectStore(id)
    const namespace = localStore || !adapter.remoteObject || !adapter.resolveObject
      ? null
      : new ContextObjectNamespace(id, adapter)
    const effectiveAdapter: InspectorContextAdapter = localStore
      ? {
        ...adapter,
        remoteObject: localStore.remoteObject,
        resolveObject: localStore.resolveObject,
        getProperties: adapter.getProperties ?? localStore.getProperties,
        releaseObject: adapter.releaseObject ?? localStore.releaseObject,
        releaseObjectGroup: adapter.releaseObjectGroup ?? localStore.releaseObjectGroup,
      }
	  : namespace
		? {
			...adapter,
			remoteObject: namespace.remoteObject,
			resolveObject: namespace.resolveObject,
			getProperties: adapter.getProperties ? namespace.getProperties : undefined,
			callFunctionOn: adapter.callFunctionOn ? namespace.callFunctionOn : undefined,
			awaitPromise: adapter.awaitPromise ? namespace.awaitPromise : undefined,
			releaseObject: adapter.releaseObject ? namespace.releaseObject : undefined,
			releaseObjectGroup: adapter.releaseObjectGroup ? namespace.releaseObjectGroup : undefined,
		}
      : adapter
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
      description,
      dispose: () => {
        if (disposed) return
        disposed = true
        this.contexts.delete(id)
        this.uniqueIds.delete(uniqueId)
        for (const [objectId, contextId] of this.objectContexts) {
          if (contextId === id) {
            this.objectContexts.delete(objectId)
            this.objectGroups.delete(objectId)
          }
        }
        localStore?.dispose()
      },
    }
    this.contexts.set(id, record)
    this.uniqueIds.set(uniqueId, id)
    return record
  }

  registerContext(adapter: InspectorContextAdapter, requestedUniqueId?: string): InspectorContextRecord {
    return this.register(adapter, requestedUniqueId)
  }

  list(): ExecutionContextDescription[] {
    return [...this.contexts.values()].map((context) => context.description)
  }

  listContexts(): ExecutionContextDescription[] {
    return this.list()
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

  resolve(selector: ContextSelector = {}): InspectorContextRecord | null {
    return this.select(selector)
  }

  isLive(id: number): boolean {
    return this.contexts.has(id)
  }

  matches(
    context: InspectorContextRecord,
    selector: ContextSelector = {},
  ): boolean {
    if (!this.isLive(context.id)) return false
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
    const track = (descriptor: PropertyDescriptor): void => {
      if (descriptor.value) this.trackObject(context, descriptor.value, objectGroup)
      if (descriptor.get) this.trackObject(context, descriptor.get, objectGroup)
      if (descriptor.set) this.trackObject(context, descriptor.set, objectGroup)
    }
    for (const descriptor of properties.result) track(descriptor)
    for (const descriptor of properties.internalProperties ?? []) track(descriptor)
    return properties
  }

  async releaseObject(objectId: string): Promise<boolean> {
    const context = this.contextForObject(objectId)
    if (!context) return false
    this.objectContexts.delete(objectId)
    this.objectGroups.delete(objectId)
    try { await context.releaseObject?.(objectId) } catch { /* release is best effort */ }
    return true
  }

  async releaseObjectGroup(objectGroup: string): Promise<void> {
    const ids: string[] = []
    for (const [objectId, group] of this.objectGroups) if (group === objectGroup) ids.push(objectId)
    const contexts = new Set<InspectorContextRecord>()
    for (const objectId of ids) {
      const context = this.contextForObject(objectId)
      if (!context) continue
      contexts.add(context)
      this.objectContexts.delete(objectId)
      this.objectGroups.delete(objectId)
    }
    await Promise.all([...contexts].map(async (context) => {
      try { await context.releaseObjectGroup?.(objectGroup) } catch { /* release is best effort */ }
    }))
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
