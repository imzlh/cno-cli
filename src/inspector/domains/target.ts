import { isRecord, parseCDPMessage, type CDPMessage } from '../shared/cdp'
import type { TargetMetadata } from '../shared/wire'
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

export class TargetDomain {
	private entryUrl = 'file://'
	private target: TargetMetadata | null = null
	private discovering?: () => boolean

	constructor(private readonly dispatcher: CDPDispatcher, private readonly event: EmitEvent) {
		dispatcher.register('Target.setDiscoverTargets', (p, session) => {
			this.discovering = p.discover === true ? () => session?.isCurrent() ?? true : undefined
			if (this.discovering?.()) this.event('Target.targetCreated', { targetInfo: this.makeTarget() })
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

	setTarget(target: TargetMetadata | null): void {
		if (!this.discovering?.()) {
			this.target = target
			return
		}
		const previous = this.getTarget()
		this.target = target
		const current = this.getTarget()
		if (
			current.title !== previous.title
			|| current.type !== previous.type
			|| current.url !== previous.url
			|| current.description !== previous.description
		) {
			this.event('Target.targetInfoChanged', { targetInfo: this.makeTarget() })
		}
	}

	getTarget() {
		return {
			targetId: TARGET_ID,
			type: this.target?.type ?? 'node',
			title: this.target?.title ?? 'cno',
			url: this.target?.url ?? this.entryUrl,
			description: this.target?.description ?? 'cno',
		}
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
		const { targetId, type, title, url } = this.getTarget()
		return {
			targetId,
			type,
			title,
			url,
			attached: true,
			canAccessOpener: false,
			browserContextId: '',
		}
	}
}
