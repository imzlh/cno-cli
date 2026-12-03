import { rmSync } from 'node:fs';
import { LockStore } from '../../cts/src/lock';
import { makePosixTempDir } from './temp';

export async function withTaskLock(prefix: string, run: (root: string, lock: LockStore) => void | Promise<void>): Promise<void> {
    const root = makePosixTempDir(prefix);
    const lock = new LockStore(root, true);
    try {
        await run(root, lock);
    } finally {
        lock.close();
        rmSync(root, { recursive: true, force: true });
    }
}
