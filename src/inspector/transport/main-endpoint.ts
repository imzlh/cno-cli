import { PipeServer, type PipeLifecycle } from './pipe-rpc';
import { ChannelServer } from './channel-rpc';
import { isRpcMethod, type RpcMethod, type RpcParams } from '../shared/rpc-contract';
import { isRecord } from '../shared/cdp';
import type { DebugChannelMain, StepCode } from '../shared/native';
import { WorkerEvent } from '../shared/wire';

type Pipe = CModuleWorker.MessagePipe;

/** A handler for a single RPC method, strongly typed by its params. */
export type RpcHandler<M extends RpcMethod> = (params: RpcParams[M]) => unknown | Promise<unknown>;

/** A partial table of handlers keyed by the shared RPC method set. */
export type RpcHandlerTable = { [M in RpcMethod]?: RpcHandler<M> };

/** Internal erased handler shape stored in the registry. */
type ErasedHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

export class MainEndpoint {
	private pipeServer: PipeServer;
	private channelServer: ChannelServer;
	private handlers: RpcHandlerTable = {};

	constructor(pipe: Pipe, dc: DebugChannelMain, lifecycle?: PipeLifecycle) {
		this.pipeServer = new PipeServer(pipe, lifecycle);
		this.pipeServer.onRequest = (method, params) => this.dispatch(method, params);
		this.channelServer = new ChannelServer(dc);
	}

	registerMany(table: RpcHandlerTable): void {
		this.handlers = table;
	}

	/** False means Paused was dropped; the caller must not wait for a resume. */
	emit(event: WorkerEvent, params: unknown): boolean {
		if (event === WorkerEvent.Paused) {
			return this.channelServer.emit(event, params);
		}
		this.pipeServer.emit(event, params);
		return true;
	}

	/** Synchronous service loop, invoked from inside onBreak. Returns resume step. */
	serviceWhilePaused(): StepCode {
		return this.channelServer.service((method, params) => this.dispatchSync(method, params));
	}

	private dispatch(method: string, params: unknown): unknown | Promise<unknown> {
		if (!isRpcMethod(method)) throw new Error(`unknown rpc method: ${method}`);
		const h = this.handlers[method] as ErasedHandler | undefined;
		if (!h) throw new Error(`unknown rpc method: ${method}`);
		return h(isRecord(params) ? params : {});
	}

	private dispatchSync(method: string, params: Record<string, unknown>): unknown {
		const r = this.dispatch(method, params);
		if (r && (typeof r === 'object' || typeof r === 'function') && typeof Reflect.get(r, 'then') === 'function') {
			throw new Error(`rpc method ${method} returned a Promise during pause (must be synchronous)`);
		}
		return r;
	}
}
