import type { CdpChannel, ConnectionDeps } from '../../src/inspector/worker/connection';
import type { CDPDispatcher } from '../../src/inspector/worker/dispatcher';

export function createConnectionDeps(
    channel: CdpChannel,
    dispatcher: CDPDispatcher,
    detached: string[] = [],
    rpc?: ConnectionDeps['rpc'],
): ConnectionDeps {
    const stub = (name: string) => ({
        setConnected: (connected: boolean) => {
            if (!connected) detached.push(name);
        },
    });
    return {
        channel,
        dispatcher,
        rpc: rpc ?? ({ call: () => ({}), notify: () => {}, isPaused: () => false } as unknown as ConnectionDeps['rpc']),
        debuggerDomain: stub('debugger') as unknown as ConnectionDeps['debuggerDomain'],
        runtimeDomain: stub('runtime') as unknown as ConnectionDeps['runtimeDomain'],
        consoleDomain: stub('console') as unknown as ConnectionDeps['consoleDomain'],
        fetchDomain: stub('fetch') as unknown as ConnectionDeps['fetchDomain'],
        networkDomain: stub('network') as unknown as ConnectionDeps['networkDomain'],
    };
}
