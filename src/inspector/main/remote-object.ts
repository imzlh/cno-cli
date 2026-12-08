/** Serialize live JS values into CDP RemoteObjects, minting objectIds. */

import { getMemoryTier } from '../../../cno/src/utils/memory-tier';
import { serializeNumber, safeFnString, safeString } from '../shared/cdp';
import type {
	GetPropertiesResponse,
	ObjectPreview,
	PropertyDescriptor,
	PropertyPreview,
	RemoteObject,
	RemoteObjectSubtype,
	RemoteObjectType,
} from '../shared/cdp';

const MAX_PREVIEW_PROPS = 5;
const MAX_STR = 100;
const MAX_PROPS = 500; // cap getProperties to avoid oversized WS frames
const MAP_SIZE_GETTER = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
const SET_SIZE_GETTER = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
interface Entry { value: unknown; group: string }

const MAX_STORE_SIZE = { low: 1000, normal: 3000, high: 10000 }[getMemoryTier()] ?? 3000;

/** Index access helper that never throws on primitives. */
type Indexable = Record<PropertyKey, unknown>;

export class Serializer {
	private objSeq = 0;
	private store = new Map<string, Entry>();
	private groups = new Map<string, Set<string>>();

	add(value: unknown, group = 'default'): string {
		if (this.store.size >= MAX_STORE_SIZE) this.evictOldest();
		const id = `obj:${++this.objSeq}`;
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

	private evictOldest(): void {
		const oldest = this.store.keys().next().value;
		if (oldest !== undefined) this.release(oldest);
	}

	// ── serialization ────────────────────────────────────────────
	serialize(value: unknown, group = 'default', opts: { preview?: boolean } = {}): RemoteObject {
		switch (typeof value) {
			case 'undefined': return { type: 'undefined' };
			case 'boolean':   return { type: 'boolean', value };
			case 'string':    return { type: 'string', value };
			case 'symbol':    return { type: 'symbol', description: safeString(value), objectId: this.add(value, group) };
			case 'bigint':    return { type: 'bigint', unserializableValue: `${value}n`, description: `${value}n` };
			case 'number':    return serializeNumber(value);
			case 'function':  return { type: 'function', className: 'Function', description: safeFnString(value), objectId: this.add(value, group) };
			default: break; // 'object'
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

	/** ObjectPreview for a non-object value, or null if `value` is an object. */
	private primitivePreview(value: unknown): ObjectPreview | null {
		const base = { overflow: false, properties: [] as ObjectPreview['properties'] };
		switch (typeof value) {
			case 'undefined': return { type: 'undefined', description: 'undefined', ...base };
			case 'boolean':   return { type: 'boolean', description: String(value), ...base };
			case 'string':    return { type: 'string', description: value, ...base };
			case 'number':    return { type: 'number', description: serializeNumber(value).description ?? String(value), ...base };
			case 'bigint':    return { type: 'bigint', description: `${value}n`, ...base };
			case 'symbol':    return { type: 'symbol', description: safeString(value), ...base };
			case 'function':  return { type: 'function', description: safeFnString(value), ...base };
			default:          return null; // 'object' (incl. null, handled below)
		}
	}

	private buildPreview(value: unknown, subtype?: RemoteObjectSubtype, description?: string, includeEntries = true): ObjectPreview {
		// Report the real primitive type, or Map/Set entries preview as
		// `Number => String` rather than `1 => "a"`.
		const primitive = this.primitivePreview(value);
		if (primitive) return primitive;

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

			let keys: string[] = [];
			if (!value || (typeof value !== 'object' && typeof value !== 'function')) return preview;
			keys = safePropertyNames(value, true);
			/* Object.keys returns only own enumerable properties, but built-ins
			 * (Response, Request, URL, ...) keep theirs as prototype getters.
			 * Walk one level up to surface those in the preview. */
			if (keys.length === 0) {
				keys = safePrototypePropertyNames(value);
			}
			for (let i = 0; i < keys.length; i++) {
				if (i >= MAX_PREVIEW_PROPS) {
					preview.overflow = true;
					break;
				}
				const k = keys[i];
				if (k === undefined) continue;
				const prop = safePropertyValue(value, k);
				if (!prop.ok) continue;
				const v = prop.value;
				preview.properties.push(previewProp(k, v));
			}
			return preview;
	}

	getProperties(objectId: string, group = 'default'): GetPropertiesResponse {
			const obj = this.resolve(objectId);
			const out: PropertyDescriptor[] = [];
			if (obj === undefined || obj === null) return { result: out };
			const names = safePropertyNames(obj);
			for (const name of names) {
				if (out.length >= MAX_PROPS) break;
				let d: PropertyDescriptorRaw | undefined;
				try {
					d = Object.getOwnPropertyDescriptor(obj, name);
				} catch {}
				if (!d) continue;
				const pd: PropertyDescriptor = { name, configurable: !!d.configurable, enumerable: !!d.enumerable, isOwn: true };
			if ('value' in d) {
				pd.value = this.serialize(d.value, group);
				pd.writable = !!d.writable;
			} else {
				if (d.get) pd.get = this.serialize(d.get, group);
				if (d.set) pd.set = this.serialize(d.set, group);
			}
			out.push(pd);
		}
		return { result: out };
	}
}

type PropertyDescriptorRaw = TypedPropertyDescriptor<unknown> & { value?: unknown; writable?: boolean };

// ── helpers ─────────────────────────────────────────────────────



function objectSubtype(value: unknown): RemoteObjectSubtype | undefined {
	try {
		if (Array.isArray(value)) return 'array';
		if (value instanceof Error) return 'error';
		if (value instanceof RegExp) return 'regexp';
		if (value instanceof Date) return 'date';
		if (value instanceof Map) return 'map';
		if (value instanceof Set) return 'set';
		if (typeof WeakMap !== 'undefined' && value instanceof WeakMap) return 'weakmap';
		if (typeof WeakSet !== 'undefined' && value instanceof WeakSet) return 'weakset';
		if (value instanceof Promise) return 'promise';
		if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return 'typedarray';
		if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return 'arraybuffer';
	} catch { /* revoked proxies and prototype traps are still inspectable by id */ }
	return undefined;
}

function classNameOf(value: unknown): string {
	try {
		const ctor = value && (typeof value === 'object' || typeof value === 'function')
			? Reflect.get(value, 'constructor')
			: undefined;
		const c = ctor && (typeof ctor === 'object' || typeof ctor === 'function')
			? Reflect.get(ctor, 'name')
			: undefined;
		if (typeof c === 'string' && c) return c;
	} catch {}
	return safeClassTag(value);
}

function safePropertyNames(value: unknown, enumerable = false): string[] {
	try {
		return enumerable ? Object.keys(value as object) : Object.getOwnPropertyNames(value as object);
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

function safeClassTag(value: unknown): string {
	try {
		return Object.prototype.toString.call(value).slice(8, -1);
	} catch {
		return 'Object';
	}
}

function describeObject(value: unknown, subtype: RemoteObjectSubtype | undefined, className: string): string {
	try {
		if (subtype === 'array' && Array.isArray(value)) return `${className}(${value.length})`;
		if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(value)) return `${className}(${value.byteLength})`;
		if (subtype === 'error' && value instanceof Error) return describeError(value, className);
		if (subtype === 'regexp') return String(value);
		if (subtype === 'date') return (value as Date).toString();
		if (subtype === 'map' || subtype === 'set') {
			const size = (subtype === 'map' ? MAP_SIZE_GETTER : SET_SIZE_GETTER).call(value);
			return `${className}(${size})`;
		}
	} catch {}
	return className;
}

function describeError(error: Error, className: string): string {
	const title = errorTitle(error, className);
	const stack = typeof error.stack === 'string' ? error.stack.trim() : '';
	if (!stack) return title;
	return stack.startsWith(title) ? stack : `${title}\n${stack}`;
}

function errorTitle(error: Error, className: string): string {
	const name = safeString(error.name || className || 'Error');
	const message = typeof error.message === 'string' ? error.message : safeString(error.message);
	return message ? `${name}: ${message}` : name;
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
