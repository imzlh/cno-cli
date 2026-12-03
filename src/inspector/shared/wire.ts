/** Pipe envelope and every event/payload shape shared by both threads. */

import type { RpcMethod } from './rpc-contract'
import type { RemoteObject } from './cdp'
import type { FetchConnectionInfo } from '../../../cno/src/utils/network-hooks'

export enum PipeKind {
	RpcReq = 0,  // worker main
	RpcRes = 1,  // main worker
	Event = 2,   // main worker
}

export type PipeMsg =
	| { kind: PipeKind.RpcReq; id: number; method: RpcMethod; params: unknown }
	| { kind: PipeKind.RpcRes; id: number; result?: unknown; error?: string }
	| { kind: PipeKind.Event; method: WorkerEvent; params: unknown }

/** Main-thread worker event names. Single source of truth for emitter & router. */
export enum WorkerEvent {
	Paused = 0,
	Resumed = 1,
	ScriptParsed = 2,
	Console = 3,
	BindingCalled = 5,
	NetFetch = 6,
	NetWs = 7,
	FetchIntercept = 8,
	NetServe = 9,
	FetchInterceptCanceled = 10,
}

export function isWorkerEvent(value: unknown): value is WorkerEvent {
	return typeof value === 'number' && WorkerEvent[value] !== undefined
}

export enum NetworkEventKind {
	Req = 0,
	Res = 1,
	Data = 2,
	Done = 3,
}

/** Sub-type tag carried inside a NetWs event payload. */
export enum NetWSKind {
	Created = 0,
	Handshake = 1,
	Recv = 2,
	Sent = 3,
	Closed = 4,
}

//  simple event payloads 
export interface ScriptParsedPayload {
	scriptId: string
	url: string
	sourcePath?: string
	length: number
	endLine: number
}

/** A console argument is just a main-thread-minted RemoteObject. */
export type ConsoleArg = RemoteObject

export interface ConsoleCallFrame {
	functionName: string
	scriptId: string
	url: string
	lineNumber: number
	columnNumber: number
}

export interface ConsolePayload {
	method: string
	args: ConsoleArg[]
	timestamp: number
	callFrames?: ConsoleCallFrame[]
}

export interface BindingCalledPayload {
	name: string
	payload: string
}

export interface FetchInterceptPayload {
	requestId: string
	url: string
	method: string
	headers: Record<string, string>
	postData?: Uint8Array
	resourceType?: string
}

export interface FetchInterceptCanceledPayload {
	requestId: string
}

export type FetchConnection = FetchConnectionInfo

export type NetworkSource = 'fetch' | 'serve'

export type NetworkRequest = {
	ev: NetworkEventKind.Req
	requestId: string
	timestamp: number
	url: string
	method: string
	headers: Record<string, string>
	postData?: Uint8Array
	callFrames?: ConsoleCallFrame[]
} & (
	| { source: 'fetch'; status?: number; resourceType?: 'Fetch' | 'XHR' }
	| { source: 'serve' }
)

export type NetworkResponse = {
	ev: NetworkEventKind.Res
	requestId: string
	timestamp: number
	status: number
	headers: Record<string, string>
} & (
	| { source: 'fetch'; url?: string; requestHeaders?: Record<string, string>; connection?: FetchConnection }
	| { source: 'serve'; url: string; statusText?: string }
)

export interface NetworkData {
	ev: NetworkEventKind.Data
	source: NetworkSource
	requestId: string
	timestamp: number
	data: Uint8Array
	byteLength: number
}

export type NetworkDone = {
	ev: NetworkEventKind.Done
	requestId: string
	timestamp: number
	success: boolean
	errorText?: string
	/** Accumulated response body (main-thread buffered). Undefined if no data received. */
	body?: Uint8Array[]
	/** Total byte length of all body chunks. */
	totalBytes?: number
} & (
	| { source: 'fetch'; connection?: FetchConnection }
	| { source: 'serve' }
)

export type NetworkEvent = NetworkRequest | NetworkResponse | NetworkData | NetworkDone

// network: websocket and fetch events
export interface NetWSCreated {
	ev: NetWSKind.Created
	source: NetworkSource
	requestId: string
	url: string
	requestHeaders?: Array<[string, string]>
	callFrames?: ConsoleCallFrame[]
	timestamp: number
}

export interface NetWSHandshake {
	ev: NetWSKind.Handshake
	source: NetworkSource
	requestId: string
	status: number
	headers: Array<[string, string]>
	timestamp: number
}

export interface NetWSFrame {
	ev: NetWSKind.Recv | NetWSKind.Sent
	source: NetworkSource
	requestId: string
	opcode: number
	masked: boolean
	payloadData: string
	timestamp: number
}

export interface NetWSClosed {
	ev: NetWSKind.Closed
	source: NetworkSource
	requestId: string
	code?: number
	reason?: string
	timestamp: number
}

export type NetWSEvent = NetWSCreated | NetWSHandshake | NetWSFrame | NetWSClosed
