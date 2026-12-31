import { CDPError, CdpErrorCode } from '../shared/errors'
import type { PropertyDescriptor, RemoteObject } from '../shared/cdp'
import type { ContextSelector } from '../shared/rpc-contract'
import type { ExecutionContextDescription } from '../shared/wire'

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
    const description: ExecutionContextDescription = {
      id,
      uniqueId,
      origin: adapter.origin,
      name: adapter.name,
      auxData: { ...adapter.auxData },
    }
    let disposed = false
    const record: InspectorContextRecord = {
      ...adapter,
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
