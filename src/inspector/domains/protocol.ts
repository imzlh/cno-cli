/**
 * Low-risk CDP support domains DevTools probes while attaching. Kept close to
 * Node/V8 debugging; avoid browser/page identity.
 */

import { CDPError, CdpErrorCode, type CDPDispatcher } from '../worker/dispatcher';
import type { WorkerEndpoint } from '../transport/worker-endpoint';

export function registerProtocolHandlers(dispatcher: CDPDispatcher, rpc: WorkerEndpoint): void {
	dispatcher.register('Schema.getDomains', () => ({
		domains: [
			'Runtime', 'Debugger', 'Console', 'Network', 'Fetch',
			'Target', 'Schema', 'Log', 'Profiler', 'HeapProfiler', 'CNO',
		].map((name) => ({ name, version: '1.3' })),
	}))

	for (const method of [
		'Log.enable', 'Log.disable', 'Log.clear',
		'Log.startViolationsReport', 'Log.stopViolationsReport',
	]) dispatcher.register(method, () => ({}))

	for (const method of ['Profiler.enable', 'Profiler.disable', 'Profiler.start']) dispatcher.register(method, () => ({}))
	dispatcher.register('Profiler.stop', () => ({ profile: emptyProfile() }))
	dispatcher.register('Profiler.takePreciseCoverage', () => ({ result: [], timestamp: Date.now() / 1000 }))
	dispatcher.register('Profiler.startPreciseCoverage', () => ({ timestamp: Date.now() / 1000 }))
	for (const method of ['Profiler.stopPreciseCoverage', 'Profiler.setSamplingInterval']) dispatcher.register(method, () => ({}))

	for (const method of ['HeapProfiler.enable', 'HeapProfiler.disable']) dispatcher.register(method, () => ({}))
	dispatcher.register('HeapProfiler.collectGarbage', () => rpc.call('collectGarbage', {}))
	for (const method of ['startTrackingHeapObjects', 'stopTrackingHeapObjects', 'takeHeapSnapshot']) {
		dispatcher.register(`HeapProfiler.${method}`, () => {
			throw new CDPError(CdpErrorCode.ServerError, `HeapProfiler.${method} is not supported by QuickJS; use CNO.getMemoryUsage for memory counters`)
		})
	}
	dispatcher.register('CNO.getMemoryUsage', () => rpc.call('getMemoryUsage', {}))
}

function emptyProfile(): Record<string, unknown> {
	const now = Date.now() / 1000
	return {
		nodes: [{ id: 1, callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: 0, columnNumber: 0 }, hitCount: 0 }],
		startTime: now,
		endTime: now,
		samples: [],
		timeDeltas: [],
	}
}
