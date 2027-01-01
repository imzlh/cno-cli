/** Serialize live JS values into CDP RemoteObjects, minting objectIds. */

import { getMemoryTier } from '../../../cno/src/utils/memory-tier';
import { primitiveRemoteObject, safeString } from '../shared/cdp';
import type {
	GetPropertiesResponse,
	ObjectPreview,
	PropertyDescriptor,
	PropertyPreview,
	RemoteObject,
	RemoteObjectSubtype,
	RemoteObjectType,
} from '../shared/cdp';

const engine = import.meta.use('engine');

const MAX_PREVIEW_PROPS = 5;
const MAX_STR = 100;
const MAX_PROPS = 500; // cap getProperties to avoid oversized WS frames
const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const SET_SIZE_GETTER = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
const ARRAY_BUFFER_IS_VIEW = ArrayBuffer.isView;
const TYPED_ARRAY_LENGTH_GETTER = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')!.get!;
interface Entry { value: unknown; group: string }

const MAX_STORE_SIZE = { low: 1000, normal: 3000, high: 10000 }[getMemoryTier()] ?? 3000;
let nextObjectId = 0;

/** Index access helper that never throws on primitives. */
type Indexable = Record<PropertyKey, unknown>;

export class Serializer {
	private store = new Map<string, Entry>();
	private groups = new Map<string, Set<string>>();

	add(value: unknown, group = 'default'): string {
		if (this.store.size >= MAX_STORE_SIZE) this.evictOldest();
		const id = `obj:${++nextObjectId}`;
		this.store.set(id, { value, group });
		let ids = this.groups.get(group);
		if (!ids) {
			ids = new Set<string>();
			this.groups.set(group, ids);
		}
		ids.add(id);
		return id;
	}

	resolve(objectId: string): unknown {
		return this.store.get(objectId)?.value;
	}

	has(objectId: string): boolean {
		return this.store.has(objectId);
	}

	groupOf(objectId: string): string | undefined {
		return this.store.get(objectId)?.group;
	}

	memoryUsage(): { objectCount: number; objectGroupCount: number } {
		return { objectCount: this.store.size, objectGroupCount: this.groups.size };
	}

	release(objectId: string): void {
		const entry = this.store.get(objectId);
		if (!entry) return;
		this.store.delete(objectId);
		const ids = this.groups.get(entry.group);
		if (!ids) return;
		ids.delete(objectId);
		if (ids.size === 0) this.groups.delete(entry.group);
	}

	releaseGroup(group: string): void {
		const ids = this.groups.get(group);
		if (!ids) return;
		for (const id of ids) this.store.delete(id);
		this.groups.delete(group);
	}

	clear(): void {
		this.store.clear()
		this.groups.clear()
	}

	private evictOldest(): void {
		const oldest = this.store.keys().next().value;
		if (oldest !== undefined) this.release(oldest);
	}

	// ── serialization ────────────────────────────────────────────
	serialize(value: unknown, group = 'default', opts: { preview?: boolean } = {}): RemoteObject {
		const primitive = primitiveRemoteObject(value);
		if (primitive) {
			if (typeof value === 'symbol' || typeof value === 'function') {
				primitive.objectId = this.add(value, group);
				if (typeof value === 'function') primitive.className = 'Function';
			}
			return primitive;
		}
		if (value === null) return { type: 'object', subtype: 'null', value: null };

		const subtype = objectSubtype(value);
		const className = classNameOf(value);
		const description = describeObject(value, subtype, className);
		const ro: RemoteObject = { type: 'object', className, description, objectId: this.add(value, group) };
		if (subtype) ro.subtype = subtype;
		if (opts.preview) ro.preview = this.buildPreview(value, subtype, description);
		return ro;
	}

	private buildPreview(value: unknown, subtype?: RemoteObjectSubtype, description?: string, includeEntries = true): ObjectPreview {
		// Report the real primitive type, or Map/Set entries preview as
		// `Number => String` rather than `1 => "a"`.
		const primitive = primitiveRemoteObject(value);
		if (primitive) {
			return {
				type: primitive.type,
				description: primitive.description ?? String(value),
				overflow: false,
				properties: [],
			};
		}

		const sub = subtype ?? objectSubtype(value);
		const desc = description ?? describeObject(value, sub, classNameOf(value));
		const preview: ObjectPreview = { type: 'object', subtype: sub, description: desc, overflow: false, properties: [] };

		if (sub === 'error') {
			appendErrorPreview(preview, value);
			return preview;
		}

		if (sub === 'map' || sub === 'set') {
			if (!includeEntries) {
				try {
					preview.overflow = (sub === 'map' ? MAP_SIZE_GETTER : SET_SIZE_GETTER).call(value) > 0;
				} catch {}
				return preview;
			}
			preview.entries = [];
			let n = 0;
			try {
				if (sub === 'map') {
					for (const [k, v] of value as Map<unknown, unknown>) {
						if (n++ >= MAX_PREVIEW_PROPS) {
							preview.overflow = true;
							break;
						}
						preview.entries.push({
							key: this.buildPreview(k, undefined, undefined, false),
							value: this.buildPreview(v, undefined, undefined, false),
						});
					}
				} else {
					for (const v of value as Set<unknown>) {
						if (n++ >= MAX_PREVIEW_PROPS) {
							preview.overflow = true;
							break;
						}
						preview.entries.push({ value: this.buildPreview(v, undefined, undefined, false) });
					}
				}
			} catch {}
			return preview;
		}

		if (!value || (typeof value !== 'object' && typeof value !== 'function')) return preview;
		let keys = safePropertyKeys(value, MAX_PREVIEW_PROPS + 1, true);
		/* Object.keys returns only own enumerable properties, but built-ins
		 * (Response, Request, URL, ...) keep theirs as prototype getters.
		 * Walk one level up to surface those in the preview. */
		if (keys.length === 0) {
			keys = safePrototypePropertyNames(value);
		}
		for (let index = 0; index < keys.length; index++) {
			if (index >= MAX_PREVIEW_PROPS) {
				preview.overflow = true;
				break;
			}
			const key = keys[index];
			if (key === undefined) continue;
			const prop = safePropertyValue(value, key);
			if (!prop.ok) continue;
			preview.properties.push(previewProp(key, prop.value));
		}
		return preview;
	}

	getProperties(objectId: string, group = 'default', accessorPropertiesOnly = false, ownProperties = false): GetPropertiesResponse {
		const value = this.resolve(objectId);
		const response: GetPropertiesResponse = { result: [] };
		if (value === undefined || value === null) return response;
		const object = Object(value);
		const seen = new Set<PropertyKey>();
		const prototypes = new Set<object>();
		const descriptors: Array<{ key: PropertyKey; owner: object; descriptor: PropertyDescriptorRaw }> = [];
		let current: object | null = object;
		while (current && !prototypes.has(current) && prototypes.size < MAX_PROPS && descriptors.length < MAX_PROPS) {
			prototypes.add(current);
			const keys = safePropertyKeys(current, accessorPropertiesOnly ? Infinity : MAX_PROPS);
			for (const key of keys) {
				if (descriptors.length >= MAX_PROPS) break;
				if (seen.has(key)) continue;
				let descriptor: PropertyDescriptorRaw | undefined;
				try { descriptor = Object.getOwnPropertyDescriptor(current, key); } catch {}
				if (!descriptor) continue;
				seen.add(key);
				if (accessorPropertiesOnly && 'value' in descriptor) continue;
				descriptors.push({ key, owner: current, descriptor });
			}
			let prototype: object | null = null;
			try { prototype = Object.getPrototypeOf(current); } catch {}
			if (ownProperties) break;
			current = prototype;
		}
		const prototype = !accessorPropertiesOnly ? safeGetPrototype(object) : null;
		let available = MAX_STORE_SIZE - this.store.size;
		if (prototype && available > 0) {
			response.internalProperties = [{ name: '[[Prototype]]', value: this.serialize(prototype, group) }];
			available--;
		}
		for (const { key, owner, descriptor } of descriptors) {
			const symbol = typeof key === 'symbol' ? key : undefined;
			const handles = (symbol ? 1 : 0) + ('value' in descriptor
				? remoteHandleCount(descriptor.value)
				: remoteHandleCount(descriptor.get) + remoteHandleCount(descriptor.set));
			if (handles > available) break;
			const property: PropertyDescriptor = {
				name: String(key), configurable: !!descriptor.configurable, enumerable: !!descriptor.enumerable, isOwn: owner === object,
			};
			if (symbol) property.symbol = this.serialize(symbol, group);
			if ('value' in descriptor) {
				property.value = this.serialize(descriptor.value, group);
				property.writable = !!descriptor.writable;
			} else {
				property.get = this.serialize(descriptor.get, group);
				property.set = this.serialize(descriptor.set, group);
			}
			response.result.push(property);
			available -= handles;
		}
		return response;
	}

	queryObjects(prototypeObjectId: string, group = 'runtime', objects: unknown[] = []): RemoteObject {
		const prototype = this.resolve(prototypeObjectId);
		if (prototype === undefined || prototype === null
			|| (typeof prototype !== 'object' && typeof prototype !== 'function')) {
			throw new Error('Could not find object with given prototype id');
		}
		const candidates = new Set<object>();
		for (const entry of [...this.store.values()]) {
			const value = entry.value;
			if (value === null || (typeof value !== 'object' && typeof value !== 'function')) continue;
			candidates.add(value);
		}
		for (const value of candidates) {
			const chain = new Set<object>();
			let current: object | null = value;
			let matched = false;
			while (current && !engine.isProxy(current) && !chain.has(current) && chain.size < MAX_PROPS) {
				chain.add(current);
				try { current = Object.getPrototypeOf(current); } catch { break; }
				if (current === prototype) matched = true;
			}
			if (matched && current === null) {
				Object.defineProperty(objects, objects.length, { value, configurable: true, enumerable: true, writable: true });
			}
		}
		return { type: 'object', subtype: 'array', className: 'Array', description: 'Array(' + objects.length + ')', objectId: this.add(objects, group) };
	}
}

type PropertyDescriptorRaw = TypedPropertyDescriptor<unknown> & { value?: unknown; writable?: boolean };

// ── helpers ─────────────────────────────────────────────────────



function objectSubtype(value: unknown): RemoteObjectSubtype | undefined {
	try {
		if (Array.isArray(value)) return 'array';
		if (engine.isError(value)) return 'error';
		if (engine.isRegExp(value)) return 'regexp';
		if (engine.isDate(value)) return 'date';
		if (engine.isMap(value)) return 'map';
		if (engine.isSet(value)) return 'set';
		if (typeof WeakMap !== 'undefined' && value instanceof WeakMap) return 'weakmap';
		if (typeof WeakSet !== 'undefined' && value instanceof WeakSet) return 'weakset';
		if (engine.isPromise(value)) return 'promise';
		if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return 'typedarray';
		if (engine.isArrayBuffer(value)) return 'arraybuffer';
	} catch { /* revoked proxies and prototype traps are still inspectable by id */ }
	return undefined;
}

function classNameOf(value: unknown): string {
	try {
		let current = Object(value) as object | null;
		let depth = 0;
		while (current && depth++ < MAX_PROPS) {
			const constructor = Object.getOwnPropertyDescriptor(current, 'constructor');
			if (constructor) {
				if (!('value' in constructor) || typeof constructor.value !== 'function') return 'Object';
				const name = Object.getOwnPropertyDescriptor(constructor.value, 'name');
				return name && 'value' in name && typeof name.value === 'string' && name.value ? name.value : 'Object';
			}
			current = Object.getPrototypeOf(current);
		}
	} catch {}
	return 'Object';
}

function remoteHandleCount(value: unknown): number {
	return value !== null && (typeof value === 'object' || typeof value === 'function' || typeof value === 'symbol') ? 1 : 0;
}

function safeGetPrototype(value: object): object | null {
	try { return Object.getPrototypeOf(value) } catch { return null }
}

function safePropertyKeys(value: object, limit: number, enumerable: true): string[];
function safePropertyKeys(value: object, limit: number, enumerable?: false): PropertyKey[];
function safePropertyKeys(value: object, limit: number, enumerable = false): PropertyKey[] {
	try {
		if (ARRAY_BUFFER_IS_VIEW(value) && !engine.isDataView(value) && TYPED_ARRAY_LENGTH_GETTER.call(value) >= limit) {
			const keys: string[] = [];
			for (let index = 0; index < limit; index++) keys.push(`${index}`);
			return keys;
		}
		return enumerable ? Object.keys(value) : Reflect.ownKeys(value);
	} catch {
		return [];
	}
}

function safePrototypePropertyNames(value: object | Function): string[] {
	try {
		const proto = Object.getPrototypeOf(value);
		if (!proto || proto === Object.prototype) return [];
		return Object.getOwnPropertyNames(proto).filter(
			k => k !== 'constructor' && k !== '__proto__' && k !== 'prototype'
		);
	} catch {
		return [];
	}
}

function safePropertyValue(value: object | Function, key: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: (value as Indexable)[key] };
	} catch {
		return { ok: false };
	}
}

function describeObject(value: unknown, subtype: RemoteObjectSubtype | undefined, className: string): string {
	try {
		if (subtype === 'array' && Array.isArray(value)) return `${className}(${value.length})`;
		if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return `${className}(${value.byteLength})`;
		if (subtype === 'error' && engine.isError(value)) {
			const error = value as Error;
			const name = safeString(error.name || className || 'Error');
			const message = typeof error.message === 'string' ? error.message : safeString(error.message);
			const title = message ? `${name}: ${message}` : name;
			const stack = typeof error.stack === 'string' ? error.stack.trim() : '';
			return !stack ? title : stack.startsWith(title) ? stack : `${title}\n${stack}`;
		}
		if (subtype === 'regexp') return String(value);
		if (subtype === 'date') return (value as Date).toString();
		if (subtype === 'map' || subtype === 'set') {
			const size = (subtype === 'map' ? MAP_SIZE_GETTER : SET_SIZE_GETTER).call(value);
			return `${className}(${size})`;
		}
	} catch {}
	return className;
}

function previewProp(name: string, v: unknown): PropertyPreview {
	const t = typeof v;
	if (v === null) return { name, type: 'object', subtype: 'null', value: 'null' };
	if (t === 'object') {
		const sub = objectSubtype(v);
		return { name, type: 'object', subtype: sub, value: abbreviate(v, sub) };
	}
	if (t === 'function') return { name, type: 'function', value: '' };
	if (typeof v === 'string') return { name, type: 'string', value: v.length > MAX_STR ? v.slice(0, MAX_STR) + '…' : v };
	return { name, type: t as RemoteObjectType, value: safeString(v) };
}

function abbreviate(v: unknown, subtype?: RemoteObjectSubtype): string {
	try {
		if (subtype === 'array' && Array.isArray(v)) return `Array(${v.length})`;
		return classNameOf(v);
	} catch { return 'Object'; }
}

function appendErrorPreview(preview: ObjectPreview, value: unknown): void {
	if (!value || typeof value !== 'object') return;
	const props: PropertyPreview[] = [];
	const name = safePropertyValue(value, 'name');
	props.push({ name: 'name', type: 'string', value: safeString((name.ok && name.value) || 'Error') });
	for (const key of ['message', 'stack']) {
		const prop = safePropertyValue(value, key);
		if (prop.ok && typeof prop.value === 'string' && prop.value) {
			props.push({ name: key, type: 'string', value: truncatePreviewString(prop.value) });
		}
	}
	const causeProp = safePropertyValue(value, 'cause');
	const cause = causeProp.ok ? causeProp.value : undefined;
	if (cause !== undefined) {
		if (cause === null) {
			props.push({ name: 'cause', type: 'object', subtype: 'null', value: 'null' });
		} else if (typeof cause === 'object') {
			const subtype = objectSubtype(cause);
			props.push({ name: 'cause', type: 'object', subtype, value: abbreviate(cause, subtype) });
		} else if (typeof cause === 'function') {
			props.push({ name: 'cause', type: 'function', value: '' });
		} else {
			props.push({ name: 'cause', type: typeof cause as RemoteObjectType, value: truncatePreviewString(safeString(cause)) });
		}
	}
	preview.properties = props.slice(0, MAX_PREVIEW_PROPS);
	preview.overflow = props.length > MAX_PREVIEW_PROPS;
}

function truncatePreviewString(value: string): string {
	return value.length > MAX_STR ? value.slice(0, MAX_STR) + '...' : value;
}
