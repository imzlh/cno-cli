// Control operations use the channel. Inspect operations switch with pause
// state; lifecycle RPC always uses the pipe.

import { PipeClient } from './pipe-rpc';
import { log } from '../../../cts/src/utils/log';
import { errMsg } from '../../../cts/src/utils/misc';
import { isRecord } from '../shared/cdp';
import { ChannelRecv, DebugState, ExceptionBreakMode, type DebugChannelWorker, type StepCode } from '../shared/native';
import { transportOf, type PauseOnExceptionsState, type RpcMethod, type RpcParams } from '../shared/rpc-contract';
import { isWorkerEvent, type WorkerEvent } from '../shared/wire';

const timers = import.meta.use('timers');

type Pipe = CModuleWorker.MessagePipe;
type Pending = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

function isExceptionBreakpointState(value: unknown): value is PauseOnExceptionsState {
	return value === 'none' || value === 'caught' || value === 'uncaught' || value === 'all';
}

function exceptionBreakModeFromState(state: PauseOnExceptionsState): number {
	switch (state) {
		case 'none': return ExceptionBreakMode.None;
		case 'caught': return ExceptionBreakMode.Caught;
		case 'uncaught': return ExceptionBreakMode.Uncaught;
		case 'all': return ExceptionBreakMode.All;
	}
}

export class WorkerEndpoint {
	private pipe: PipeClient;
	private nextChannelId = 1;
	private channelPending = new Map<number, Pending>();
	private channelPollTimer: number | null = null;
	private channelClosed: Error | null = null;
	private paused = false;

	/** Events pushed from the main thread (paused, console, scriptParsed, …). */
	onEvent: ((event: WorkerEvent, params: unknown) => void) | null = null;

	constructor(pipe: Pipe, private dc: DebugChannelWorker) {
		this.channelPollTimer = timers.setTimeout(this.pollChannel, 0);
		this.pipe = new PipeClient(pipe, (reason) => {
			this.onEvent = null;
			try { this.disposeChannel(reason); } catch {
				// dispose rejects pending RPCs before stopping the native channel.
				// The main thread may already have stopped it during teardown.
			}
		});
		// Each transport contains listener errors at its receive boundary.
		this.pipe.onEvent = (event, params) => {
			this.onEvent?.(event, params);
		}
	}

	private disposeChannel(reason = 'debug channel closed'): void {
		if (this.channelClosed) return;
		this.channelClosed = new Error(reason);
		if (this.channelPollTimer !== null) timers.clearTimeout(this.channelPollTimer);
		this.channelPollTimer = null;
		this.failChannelPending(this.channelClosed);
		this.dc.stop();
	}

	private failChannelPending(error: Error): void {
		for (const pending of this.channelPending.values()) pending.reject(error);
		this.channelPending.clear();
	}

	private applyControl(method: RpcMethod, params: unknown): void {
		if (this.channelClosed) throw this.channelClosed;
		const record = isRecord(params) ? params : null;
		switch (method) {
			case 'addBreakpoint': {
				const url = record && typeof record.url === 'string' ? record.url : null;
				const line = record && typeof record.line === 'number' ? record.line : null;
				const col = record && typeof record.col === 'number' ? record.col : -1;
				if (url === null || line === null) break;
				log.debug('debug', () => `channel.control: addBreakpoint ${url}:${line}`);
				this.dc.addBreakpoint(url, line, col);
				break;
			}
			case 'removeBreakpoint': {
				const url = record && typeof record.url === 'string' ? record.url : null;
				const line = record && typeof record.line === 'number' ? record.line : null;
				if (url === null || line === null) break;
				log.debug('debug', () => `channel.control: removeBreakpoint ${url}:${line}`);
				this.dc.removeBreakpoint(url, line);
				break;
			}
			case 'setBreakpointsActive':
				this.dc.setBreakpointsActive(!!record?.active);
				break;
			case 'setExceptionBreakpoint': {
				const state = record?.state;
				if (isExceptionBreakpointState(state)) this.dc.setExceptionBreakpoint(exceptionBreakModeFromState(state));
				break;
			}
			default:
				log.debug('debug', () => `channel.control: ignoring non-control method ${method}`);
		}
	}

	private sendChannel(method: RpcMethod, params: unknown): Promise<unknown> {
		if (this.channelClosed) return Promise.reject(this.channelClosed);
		const id = this.nextChannelId++;
		return new Promise<unknown>((resolve, reject) => {
			this.channelPending.set(id, { resolve, reject });
			try {
				if (!this.dc.send(id, method, params)) {
					this.channelPending.delete(id);
					reject(new Error('debug channel send failed (queue full)'));
				}
			} catch (e) {
				this.channelPending.delete(id);
				reject(e instanceof Error ? e : new Error(String(e)));
			}
		});
	}

	private drainChannel(): void {
		while (!this.channelClosed) {
			const message = this.dc.recv();
			if (!message) break;
			if (message.kind === ChannelRecv.Reply) {
				const pending = this.channelPending.get(message.id);
				if (!pending) continue;
				this.channelPending.delete(message.id);
				const payload = isRecord(message.payload) ? message.payload : {};
				const error = payload.error;
				if (typeof error === 'string' && error.length > 0) pending.reject(new Error(error));
				else pending.resolve(payload.result);
			} else if (message.kind === ChannelRecv.Event && isWorkerEvent(message.type)) {
				try { this.onEvent?.(message.type, message.payload); } catch {}
			}
		}
	}

	private drainChannelQuietly(): void {
		try { this.drainChannel(); } catch { this.disposeChannel(); }
	}

	private pollChannel = (): void => {
		if (this.channelClosed) return;
		try { this.dc.waitRecv(this.paused ? 1 : 20); }
		catch { this.disposeChannel(); return; }
		this.drainChannelQuietly();
		if (!this.channelClosed) this.channelPollTimer = timers.setTimeout(this.pollChannel, 0);
	};

	dispose(): void {
		this.pipe.dispose();
	}

	/** Invoke a main-thread handler (inspect) or apply a control op. */
	call<M extends RpcMethod>(method: M, params: RpcParams[M]): Promise<unknown> {
		const transport = transportOf(method)
		if (transport === 'control') {
			try {
				this.applyControl(method, params)
			} catch (e) {
				return Promise.reject(e instanceof Error ? e : new Error(String(e)))
			}
			return Promise.resolve({})
		}
		if (transport === 'lifecycle') return this.pipe.call(method, params)
		return this.paused ? this.sendChannel(method, params) : this.pipe.call(method, params);
	}

	// Notifications must not turn transport failures into worker crash reports.
	notify<M extends RpcMethod>(method: M, params: RpcParams[M]): void {
		try {
			void this.call(method, params).catch((e: unknown) => {
				log.debug('debug', () => `rpc notify ${method} failed: ${errMsg(e)}`)
			})
		} catch (e) {
			log.debug('debug', () => `rpc notify ${method} threw: ${errMsg(e)}`)
		}
	}

	/** Flip transport mode. Driven by doResume / setConnected in DebuggerDomain. */
	setPaused(v: boolean): void {
		if (this.paused === v) return;
		this.paused = v;
		if (this.channelClosed) return;
		log.debug('debug', () => `channel.setActive: ${v} pending=${this.channelPending.size}`);
		if (!v) {
			this.drainChannelQuietly();
			this.failChannelPending(new Error('Execution resumed'));
		}
	}

	/** Whether the main thread is currently paused at a safepoint. */
	isPaused(): boolean {
		if (this.paused) return true
		try {
			return this.dc.state() === DebugState.Paused
		} catch {
			return this.paused
		}
	}

	/** Request a pause at the next safepoint (works while RUNNING). */
	signalInterrupt(): void {
		try { this.dc.interrupt(); } catch {}
	}

	/** Resume the paused main thread, optionally stepping (a Step code). */
	beginResume(step: StepCode): void {
		try { this.dc.resume(step); } catch {}
	}
}
