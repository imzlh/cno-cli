// Paused execution cannot pump the main event loop; service inspect RPC
// synchronously until the worker resumes execution.

import { log } from '../../../cts/src/utils/log';
import { isRecord } from '../shared/cdp';
import { ChannelReq, Step, type DebugChannelMain, type StepCode } from '../shared/native';
import { isRpcMethod } from '../shared/rpc-contract';
import type { WorkerEvent } from '../shared/wire';

/** A registered RPC handler resolved synchronously while paused. */
export type SyncDispatch = (method: string, params: Record<string, unknown>) => unknown;

/** Shape of a reply payload carried back over the channel. */
interface ReplyPayload { result?: unknown; error?: string }

function toStepCode(value: unknown): StepCode {
	const step = typeof value === 'number' ? value | 0 : Step.None
	return step === Step.Into || step === Step.Over || step === Step.Out ? step : Step.None
}

export class ChannelServer {
	constructor(private dc: DebugChannelMain) {}

	// A dropped Paused event must not enter service(): no resume can arrive.
	emit(event: WorkerEvent, params: unknown): boolean {
		try {
			return this.dc.notify(event, params) !== false;
		} catch {
			return false;
		}
	}

	private replyQuietly(id: number, resp: ReplyPayload): void {
		try {
			this.dc.reply(id, resp);
		} catch {}
	}

	// waitRequest applies control operations in C while waiting for inspect/resume.
	service(dispatchSync: SyncDispatch): StepCode {
		while (true) {
			let req: ReturnType<DebugChannelMain['waitRequest']>;
			try { req = this.dc.waitRequest(); }
			catch (e) {
				log.debug('debug', () => `channel.service: waitRequest threw: ${e}`);
				return Step.None; // channel torn down (EAGAIN from dc.stop())
			}

			if (req.kind === ChannelReq.Resume) {
				const step = Reflect.get(req, 'step');
				log.debug('debug', () => `channel.service: resume step=${String(step)}`);
				return toStepCode(step);
			}

			const id = Reflect.get(req, 'id');
			const method = Reflect.get(req, 'method');
			const raw = Reflect.get(req, 'params');
			const params = isRecord(raw) ? raw : {};
			let resp: ReplyPayload;
			if (typeof id !== 'number' || typeof method !== 'string' || !isRpcMethod(method)) {
				log.debug('debug', () => `channel.service: invalid inspect request, req keys=${Object.keys(req).join(',')}`);
				resp = { error: `invalid inspect request` };
			} else {
				try { resp = { result: dispatchSync(method, params) }; }
				catch (e) { resp = { error: e instanceof Error ? e.message : String(e) }; }
			}
			if (typeof id === 'number') this.replyQuietly(id, resp);
		}
	}
}
