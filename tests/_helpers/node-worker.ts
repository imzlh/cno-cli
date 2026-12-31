import { Worker, type WorkerOptions } from 'node:worker_threads';

export async function nextWorkerMessages<T = unknown>(worker: Worker, count: number, start?: () => void): Promise<T[]> {
    const { promise, resolve, reject } = Promise.withResolvers<T[]>();
    const messages: T[] = [];
    const onMessage = (value: T) => {
        if (messages.push(value) === count) resolve(messages.slice());
    };
    const onExit = (code: number) => reject(new Error(
        `Worker exited with code ${code} after ${messages.length}/${count} replies`,
    ));
    worker.on('message', onMessage);
    worker.on('error', reject);
    worker.on('messageerror', reject);
    worker.on('exit', onExit);
    try {
        start?.();
        return await promise;
    } finally {
        worker.off('message', onMessage);
        worker.off('error', reject);
        worker.off('messageerror', reject);
        worker.off('exit', onExit);
    }
}

export async function nextWorkerMessage<T = unknown>(worker: Worker, start?: () => void): Promise<T> {
    const [message] = await nextWorkerMessages<T>(worker, 1, start);
    return message;
}

export async function withEvalWorker(source: string, run: (worker: Worker) => Promise<void>, options?: WorkerOptions) {
    const worker = new Worker(source, { ...options, eval: true });
    try {
        await run(worker);
    } finally {
        await worker.terminate();
    }
}
