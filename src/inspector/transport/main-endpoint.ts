import { log } from '../../../cts/src/utils/log';
import { errMsg } from '../../../cts/src/utils/misc';
import { isRpcMethod, type RpcMethod, type RpcParams } from '../shared/rpc-contract';
import { isRecord } from '../shared/cdp';
import { ChannelReq, Step, type DebugChannelMain, type StepCode } from '../shared/native';
import { PipeKind, WorkerEvent } from '../shared/wire';

type Pipe = CModuleWorker.MessagePipe;

/** A handler for a single RPC method, strongly typed by its params. */
export type RpcHandler<M extends RpcMethod> = (params: RpcParams[M]) => unknown | Promise<unknown>;

/** A partial table of handlers keyed by the shared RPC method set. */
export type RpcHandlerTable = { [M in RpcMethod]?: RpcHandler<M> };

/** Internal erased handler shape stored in the registry. */
type ErasedHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

export class MainEndpoint {
	private handlers: RpcHandlerTable = {};

	constructor(private pipe: Pipe, private dc: DebugChannelMain, lifecycle: {
		onMessageError?: (error: unknown) => void;
		onClose?: () => void;
	} = {}) {
		pipe.onmessage = (msg: unknown) => this.onPipeMessage(msg);
		pipe.onmessageerror = (error: unknown) => {
			log.error('pipe-rpc', `main pipe error: ${error}`);
			try { lifecycle.onMessageError?.(error); } catch {}
		};
		pipe.onclose = () => {
			try { lifecycle.onClose?.(); } catch {}
		};
	}

	registerMany(table: RpcHandlerTable): void {
		this.handlers = table;
	}

	/** False means Paused was dropped; the caller must not wait for a resume. */
	emit(event: WorkerEvent, params: unknown): boolean {
		if (event === WorkerEvent.Paused) {
			try { return this.dc.notify(event, params) !== false; }
			catch { return false; }
		}
		this.pipe.postMessage({ kind: PipeKind.Event, method: event, params });
		return true;
	}

	/** Synchronous service loop, invoked from inside onBreak. Returns resume step. */
	serviceWhilePaused(): StepCode {
		while (true) {
			let req: ReturnType<DebugChannelMain['waitRequest']>;
			try { req = this.dc.waitRequest(); }
			catch (error) {
				log.debug('debug', () => `channel.service: waitRequest threw: ${error}`);
				return Step.None;
			}
			if (req.kind === ChannelReq.Resume) {
				const value = Reflect.get(req, 'step');
				log.debug('debug', () => `channel.service: resume step=${String(value)}`);
				const step = typeof value === 'number' ? value | 0 : Step.None;
				return step === Step.Into || step === Step.Over || step === Step.Out ? step : Step.None;
			}
			const id = Reflect.get(req, 'id');
			const method = Reflect.get(req, 'method');
			let response: { result?: unknown; error?: string };
			if (typeof id !== 'number' || typeof method !== 'string' || !isRpcMethod(method)) {
				log.debug('debug', () => `channel.service: invalid inspect request, req keys=${Object.keys(req).join(',')}`);
				response = { error: 'invalid inspect request' };
			} else {
				try {
					const result = this.dispatch(method, Reflect.get(req, 'params'));
					if (result && (typeof result === 'object' || typeof result === 'function') && typeof Reflect.get(result, 'then') === 'function') {
						throw new Error(`rpc method ${method} returned a Promise during pause (must be synchronous)`);
					}
					response = { result };
				} catch (error) { response = { error: errMsg(error) }; }
			}
			if (typeof id === 'number') {
				try { this.dc.reply(id, response); } catch {}
			}
		}
	}

	private dispatch(method: RpcMethod, params: unknown): unknown | Promise<unknown> {
		const h = this.handlers[method] as ErasedHandler | undefined;
		if (!h) throw new Error(`unknown rpc method: ${method}`);
		return h(isRecord(params) ? params : {});
	}

	private async onPipeMessage(msg: unknown): Promise<void> {
		if (!msg || typeof msg !== 'object' || Reflect.get(msg, 'kind') !== PipeKind.RpcReq) return;
		const id = Reflect.get(msg, 'id');
		const method = Reflect.get(msg, 'method');
		if (typeof id !== 'number') return;
		if (typeof method !== 'string' || !isRpcMethod(method)) {
			this.reply({ kind: PipeKind.RpcRes, id, error: `unknown rpc method: ${String(method)}` });
			return;
		}
		try {
			const result = await this.dispatch(method, Reflect.get(msg, 'params'));
			this.reply({ kind: PipeKind.RpcRes, id, result }, () => {
				this.reply({ kind: PipeKind.RpcRes, id, error: `rpc result for ${method} is not transferable` });
			});
		} catch (error) {
			this.reply({ kind: PipeKind.RpcRes, id, error: errMsg(error) });
		}
	}

	private reply(payload: Record<string, unknown>, onFail?: () => void): void {
		try { this.pipe.postMessage(payload); }
		catch (error) {
			log.error('pipe-rpc', `failed to post rpc reply: ${errMsg(error)}`);
			try { onFail?.(); } catch {}
		}
	}
}
