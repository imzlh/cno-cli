import type { Inspector } from './main/inspector'
import type { GetPropertiesResponse, RemoteObject } from './shared/cdp'

// Published on the evbus `cno.inspector` channel; node:inspector discovers it
// there. The native module ships with the pinned circu.js core.
const evbus = import.meta.use('evbus')
const INSPECTOR_NAMESPACE = 'cno.inspector'
const INSPECTOR_BRIDGE_KEY = 'bridge'

export interface OpenInspectorOptions {
	port?: number
	host?: string
	wait?: boolean
}

export interface InspectorTarget {
	type?: 'node' | 'page'
	title?: string
	url?: string
	description?: string
}

export interface InspectorContextOptions {
	name: string
	uniqueId?: string
	nativeContextId?: number
	origin?: string
	auxData?: Record<string, unknown>
	evaluate(expression: string, sourceURL?: string): unknown | PromiseLike<unknown>
	getScriptSource?(scriptId: string): string | PromiseLike<string>
	compile?(expression: string, sourceURL?: string): unknown | PromiseLike<unknown>
	globalLexicalScopeNames?(): string[] | PromiseLike<string[]>
	remoteObject?(value: unknown, objectGroup?: string): RemoteObject
	resolveObject?(objectId: string): unknown
	getProperties?(objectId: string, options?: {
		ownProperties?: boolean
		accessorPropertiesOnly?: boolean
		generatePreview?: boolean
		objectGroup?: string
	}): GetPropertiesResponse | PromiseLike<GetPropertiesResponse>
	queryObjects?(prototypeObjectId: string, objectGroup?: string): RemoteObject | PromiseLike<RemoteObject>
	callFunctionOn?(functionDeclaration: string, objectId: string | undefined, arguments_: unknown[]): unknown | PromiseLike<unknown>
	awaitPromise?(objectId: string): unknown | PromiseLike<unknown>
	releaseObject?(objectId: string): void | PromiseLike<void>
	releaseObjectGroup?(objectGroup: string): void | PromiseLike<void>
}

export interface InspectorContextHandle {
	readonly id: number
	readonly uniqueId: string
	matches(selector?: { contextId?: number; uniqueContextId?: string }): boolean
	console(method: string, ...args: unknown[]): void
	remoteObject(value: unknown, objectGroup?: string): { type: string; objectId?: string }
	resolveObject(objectId: string): unknown
	dispose(): void
}

export interface InspectorSession {
	readonly sessionId?: string
	isCurrent(): boolean
	emit(event: string, params?: Record<string, unknown>): boolean
}

export type InspectorHandler = (
	params: Record<string, unknown>,
	session: InspectorSession,
) => object | void | PromiseLike<object | void>

export interface InspectorDomainHandle {
	emit(event: string, params?: Record<string, unknown>, sessionId?: string): boolean
	dispose(): void
}

export interface InspectorBridge {
	open(options?: OpenInspectorOptions): Promise<string>
	close(): Promise<void>
	url(): string | undefined
	waitForDebugger(): Promise<void>
	isActive(): boolean
	setTarget(target: InspectorTarget | null): void
	registerContext(options: InspectorContextOptions): InspectorContextHandle
	registerDomain(name: string, commands: Record<string, InspectorHandler>, onDetach?: () => void): InspectorDomainHandle
	readonly ProtocolError: new (code: number, message: string, data?: unknown) => Error & {
		readonly code: number
		readonly data?: unknown
	}
}

export interface InspectorBridgeInstallOptions {
	entryFile: string
	onOpen?: (inspector: Inspector) => void
	getCurrentInspector?: () => Inspector | null
	setCurrentInspector?: (inspector: Inspector | null) => void
}

export interface InstalledInspectorBridge extends InspectorBridge {
	dispose(): Promise<void>
}

interface ContextRegistration {
	options: InspectorContextOptions
	handle: InspectorContextHandle | null
	disposed: boolean
}

interface DomainRegistration {
	name: string
	commands: Record<string, InspectorHandler>
	onDetach?: () => void
	handle: InspectorDomainHandle | null
	disposed: boolean
}

export function installInspectorBridge(options: InspectorBridgeInstallOptions): InstalledInspectorBridge {
	let opening: Promise<Inspector> | null = null
	let closing: Promise<void> | null = null
	let disposed = false
	let localInspector: Inspector | null = null
	const contexts: ContextRegistration[] = []
	const domains: DomainRegistration[] = []
	let pendingTarget: InspectorTarget | null = null

	const current = (): Inspector | null => options.getCurrentInspector ? options.getCurrentInspector() : localInspector
	const publish = (inspector: Inspector | null): void => {
		localInspector = inspector
		options.setCurrentInspector?.(inspector)
	}

	const mountRegistrations = (inspector: Inspector): void => {
		if (pendingTarget) inspector.setTarget(pendingTarget)
		for (const entry of contexts) {
			if (!entry.disposed && !entry.handle) entry.handle = inspector.registerContext(entry.options)
		}
		for (const entry of domains) {
			if (!entry.disposed && !entry.handle) {
				entry.handle = inspector.registerDomain(entry.name, entry.commands, entry.onDetach)
			}
		}
	}

	const unmountRegistrations = (): void => {
		for (const entry of contexts) entry.handle = null
		for (const entry of domains) entry.handle = null
	}

	const ensureOpen = async (openOptions: OpenInspectorOptions = {}): Promise<Inspector> => {
		if (disposed) throw new Error('Inspector bridge is closed')
		if (closing) await closing
		if (disposed) throw new Error('Inspector bridge is closed')
		if (opening) return opening
		const existing = current()
		if (existing?.inspectorUrl) return existing

		// Track loading as part of opening so concurrent callers share it and
		// close() can cancel before the inspector has been constructed.
		opening = (async () => {
			// Keep the CDP implementation out of runs that never open the inspector.
			const PendingInspector = (await import('./main/inspector')).Inspector
			if (disposed || closing) throw new Error('Inspector bridge is closed')
			const inspector = new PendingInspector({
				port: openOptions.port ?? 9229,
				host: openOptions.host ?? '127.0.0.1',
				entryFile: options.entryFile,
			})
			publish(inspector)
			try {
				await inspector.attach()
				if (disposed || closing || current() !== inspector) throw new Error('Inspector bridge is closed')
				mountRegistrations(inspector)
				options.onOpen?.(inspector)
				return inspector
			} catch (error) {
				try { await inspector.detach() } catch { /* preserve the attach failure */ }
				unmountRegistrations()
				if (current() === inspector) publish(null)
				throw error
			}
		})().finally(() => { opening = null })

		return opening
	}

	const close = (): Promise<void> => {
		if (closing) return closing
		const inspector = current()
		const pending = opening
		if (!inspector && !pending) return Promise.resolve()
		const stopped = Promise.withResolvers<void>()
		closing = stopped.promise.finally(() => { closing = null })
		void (async () => {
			try { await inspector?.detach() }
			finally {
				try { await pending } catch { /* opening owns its failure */ }
				unmountRegistrations()
				if (current() === inspector) publish(null)
			}
		})().then(stopped.resolve, stopped.reject)
		return closing
	}

	const requireContextHandle = (entry: ContextRegistration): InspectorContextHandle => {
		if (disposed || entry.disposed) throw new Error('Inspector bridge is closed')
		const inspector = closing ? null : current()
		if (inspector && !entry.handle) entry.handle = inspector.registerContext(entry.options)
		if (!entry.handle) throw new Error('Inspector is not active')
		return entry.handle
	}

	const requireDomainHandle = (entry: DomainRegistration): InspectorDomainHandle => {
		if (disposed || entry.disposed) throw new Error('Inspector bridge is closed')
		const inspector = closing ? null : current()
		if (inspector && !entry.handle) entry.handle = inspector.registerDomain(entry.name, entry.commands, entry.onDetach)
		if (!entry.handle) throw new Error('Inspector is not active')
		return entry.handle
	}

	const bridge: InstalledInspectorBridge = {
		async open(openOptions?: OpenInspectorOptions): Promise<string> {
			const inspector = await ensureOpen(openOptions)
			if (openOptions?.wait) await inspector.waitForDebugger()
			return inspector.inspectorUrl
		},
		close,
		dispose(): Promise<void> {
			disposed = true
			for (const entry of contexts) entry.disposed = true
			for (const entry of domains) entry.disposed = true
			if (evbus.get(INSPECTOR_NAMESPACE, INSPECTOR_BRIDGE_KEY) === bridge) {
				evbus.delete(INSPECTOR_NAMESPACE, INSPECTOR_BRIDGE_KEY)
			}
			return close()
		},
		url(): string | undefined {
			return current()?.inspectorUrl || undefined
		},
		async waitForDebugger(): Promise<void> {
			const inspector = await ensureOpen()
			await inspector.waitForDebugger()
		},
		isActive(): boolean {
			return current() != null
		},
		setTarget(target: InspectorTarget | null): void {
			if (disposed) throw new Error('Inspector bridge is closed')
			pendingTarget = target ? { ...target } : null
			current()?.setTarget(pendingTarget)
		},
		registerContext(contextOptions: InspectorContextOptions): InspectorContextHandle {
			if (disposed) throw new Error('Inspector bridge is closed')
			const entry: ContextRegistration = { options: contextOptions, handle: null, disposed: false }
			contexts.push(entry)
			const mounted = closing ? null : current()
			if (mounted) {
				try {
					entry.handle = mounted.registerContext(contextOptions)
				} catch (error) {
					contexts.pop()
					throw error
				}
			}
			return {
				get id() { return requireContextHandle(entry).id },
				get uniqueId() { return requireContextHandle(entry).uniqueId },
				matches(selector): boolean {
					if (entry.disposed) return false
					const handle = entry.handle
					if (!handle) {
						const hasId = selector?.contextId !== undefined
						const hasUniqueId = selector?.uniqueContextId !== undefined
						return !hasId && !hasUniqueId && entry.options.auxData?.isDefault === true
					}
					return handle.matches(selector)
				},
				console(method: string, ...args: unknown[]): void {
					const handle = requireContextHandle(entry)
					handle.console(method, ...args)
				},
				remoteObject(value: unknown, objectGroup?: string) {
					return requireContextHandle(entry).remoteObject(value, objectGroup)
				},
				resolveObject(objectId: string): unknown {
					return requireContextHandle(entry).resolveObject(objectId)
				},
				dispose(): void {
					if (entry.disposed) return
					entry.disposed = true
					entry.handle?.dispose()
					entry.handle = null
					const index = contexts.indexOf(entry)
					if (index >= 0) contexts.splice(index, 1)
				},
			}
		},
		registerDomain(name: string, commands: Record<string, InspectorHandler>, onDetach?: () => void): InspectorDomainHandle {
			if (disposed) throw new Error('Inspector bridge is closed')
			if (!name || name.includes('.')) throw new TypeError('Inspector domain name must be a non-empty identifier')
			const entry: DomainRegistration = { name, commands, onDetach, handle: null, disposed: false }
			domains.push(entry)
			const mounted = closing ? null : current()
			if (mounted) {
				try {
					entry.handle = mounted.registerDomain(name, commands, onDetach)
				} catch (error) {
					domains.pop()
					throw error
				}
			}
			return {
				emit(event: string, params?: Record<string, unknown>, sessionId?: string): boolean {
					if (entry.disposed) return false
					return entry.handle?.emit(event, params, sessionId) ?? false
				},
				dispose(): void {
					if (entry.disposed) return
					entry.disposed = true
					entry.handle?.dispose()
					entry.handle = null
					const index = domains.indexOf(entry)
					if (index >= 0) domains.splice(index, 1)
				},
			}
		},
		ProtocolError: class ProtocolError extends Error {
			readonly name = 'ProtocolError'
			constructor(readonly code: number, message: string, readonly data?: unknown) {
				super(message)
			}
		},
	}
	evbus.set(INSPECTOR_NAMESPACE, INSPECTOR_BRIDGE_KEY, bridge)
	return bridge
}
