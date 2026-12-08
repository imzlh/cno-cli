/** Target CDP domain (worker); cno exposes one fixed target. */

import { isRecord, parseCDPMessage, type CDPMessage } from '../shared/cdp'
import {
	CDPError,
	CdpErrorCode,
	formatCdpError,
	type CDPDispatcher,
	type EmitEvent,
	type CDPSessionContext,
} from '../worker/dispatcher'
import { optionalString, requiredString } from './params'

const TARGET_ID = 'cno-debug-1'
const SESSION_ID = 'cno-session-1'
const TARGET_TYPE = 'node'

export class TargetDomain {
	private entryUrl = 'file://'

	constructor(private readonly dispatcher: CDPDispatcher, private readonly event: EmitEvent) {
		dispatcher.register('Target.setDiscoverTargets', (p) => {
			if (p.discover === true) this.event('Target.targetCreated', { targetInfo: this.makeTarget() })
			return {}
		})
		dispatcher.register('Target.setAutoAttach', (p) => {
			if (p.autoAttach === true) {
				this.event('Target.attachedToTarget', {
					sessionId: SESSION_ID,
					targetInfo: this.makeTarget(),
					waitingForDebugger: false,
				})
			}
			return {}
		})
		dispatcher.register('Target.getTargets', () => ({ targetInfos: [this.makeTarget()] }))
		dispatcher.register('Target.getTargetInfo', () => ({ targetInfo: this.makeTarget() }))
		dispatcher.register('Target.closeTarget', () => ({ success: false }))
		dispatcher.register('Target.attachToTarget', () => ({ sessionId: SESSION_ID }))
		dispatcher.register('Target.createTarget', () => ({ targetId: TARGET_ID }))
		dispatcher.register('Target.getBrowserContexts', () => ({ browserContextIds: [] }))
		dispatcher.register('Target.createBrowserContext', () => ({ browserContextId: '' }))
		dispatcher.register('Target.sendMessageToTarget', async (p, session) => {
			const sessionId = optionalString(p, 'sessionId') ?? SESSION_ID
			const raw = requiredString(p, 'message')
			const response = await this.dispatchNestedMessage(raw, session)
			if (session && !session.isCurrent()) return {}
			if (response) {
				this.event('Target.receivedMessageFromTarget', {
					sessionId,
					targetId: TARGET_ID,
					message: JSON.stringify(response),
				})
			}
			return {}
		})
		dispatcher.registerNoop(
			'Target.activateTarget', 'Target.detachFromTarget',
			'Target.disposeBrowserContext', 'Target.setRemoteLocations',
			'Target.exposeDevToolsProtocol',
		)
	}

	setEntryUrl(url: string): void {
		this.entryUrl = url
	}

	private async dispatchNestedMessage(raw: string, session?: CDPSessionContext): Promise<CDPMessage | null> {
		let message: CDPMessage | null
		try {
			message = parseCDPMessage(raw)
		} catch {
			throw new CDPError(CdpErrorCode.InvalidParams, 'Target message must be valid JSON')
		}
		if (!message) throw new CDPError(CdpErrorCode.InvalidRequest, 'Target message must be a JSON object')
		const { id, method, params } = message
		if (id == null) return null
		if (!method) {
			return { id, error: { code: CdpErrorCode.InvalidRequest, message: 'CDP command method is required' } }
		}
		try {
			const nestedParams = params ?? {}
			if (!isRecord(nestedParams)) {
				throw new CDPError(CdpErrorCode.InvalidParams, 'CDP params must be an object')
			}
			const result = await this.dispatcher.dispatch(method, nestedParams, session)
			if (session && !session.isCurrent()) return null
			return { id, result: result ?? {} }
		} catch (error) {
			return { id, error: formatCdpError(error) }
		}
	}

	private makeTarget() {
		return {
			targetId: TARGET_ID,
			type: TARGET_TYPE,
			title: 'cno',
			url: this.entryUrl,
			attached: true,
			canAccessOpener: false,
			browserContextId: '',
		}
	}
}
