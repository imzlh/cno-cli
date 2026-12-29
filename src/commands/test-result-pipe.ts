import { isRecord } from '../../cts/src/utils/misc';

const engine = import.meta.use('engine');
const streams = import.meta.use('streams');
const algorithm = import.meta.use('algorithm');

const NEWLINE = 0x0a;
const MAX_RESULT_BYTES = 64 * 1024 * 1024;

export interface TestChildMessage {
    passed?: boolean;
    matches?: number;
    error?: unknown;
    failedTests?: unknown;
}

export type TestResultPipeOutcome =
    | { kind: 'result'; message: TestChildMessage }
    | { kind: 'closed' }
    | { kind: 'error'; error: unknown };

export interface TestResultPipeReader {
    readonly outcome: Promise<TestResultPipeOutcome>;
    readonly message: TestChildMessage | undefined;
    close(): void;
}

// fd 3 carries one one-way JSON result frame, not a Node IPC channel.
export function readTestChildResult(pipe: Pick<CModuleStreams.Pipe, 'onread' | 'startRead' | 'stopRead' | 'close'>): TestResultPipeReader {
    let done = false;
    const { promise: outcome, resolve } = Promise.withResolvers<TestResultPipeOutcome>();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let message: TestChildMessage | undefined;

    const finish = (value: TestResultPipeOutcome): void => {
        if (done) return;
        done = true;
        chunks.length = 0;
        resolve(value);
    };

    pipe.onread = (chunk: Uint8Array | null | undefined, error?: CModuleError.Error) => {
        if (done) return;
        if (error) {
            finish({ kind: 'error', error });
            return;
        }
        if (chunk == null) {
            finish(message === undefined ? { kind: 'closed' } : { kind: 'result', message });
            return;
        }

        if (message !== undefined) {
            if (chunk.length > 0) {
                finish({ kind: 'error', error: new Error('test worker wrote more than one result frame') });
            }
            return;
        }
        const delimiter = algorithm.bytesIndexOf(chunk, NEWLINE);
        const part = delimiter < 0 ? chunk : chunk.subarray(0, delimiter);
        if (length + part.length > MAX_RESULT_BYTES) {
            finish({ kind: 'error', error: new RangeError('test worker result exceeds 64 MiB') });
            return;
        }
        chunks.push(part);
        length += part.length;
        if (delimiter < 0) return;

        try {
            const bytes = chunks.length === 1 ? part : algorithm.bytesConcat(chunks);
            chunks.length = 0;
            const value: unknown = JSON.parse(engine.decodeString(bytes));
            if (!isRecord(value)) throw new TypeError('test worker result must be a JSON object');
            if (delimiter + 1 !== chunk.length) {
                throw new TypeError('test worker wrote more than one result frame');
            }
            message = value;
        } catch (error) {
            finish({ kind: 'error', error: new Error(`invalid test worker result: ${String(error)}`) });
        }
    };

    try {
        pipe.startRead();
    } catch (error) {
        finish({ kind: 'error', error });
    }

    return {
        outcome,
        get message(): TestChildMessage | undefined {
            return message;
        },
        close(): void {
            finish({ kind: 'closed' });
            pipe.stopRead();
            pipe.close();
        },
    };
}

export async function writeTestChildResult(message: TestChildMessage): Promise<void> {
    const json = JSON.stringify(message);
    if (json === undefined) throw new TypeError('test worker result could not be serialized');

    const pipe = new streams.Pipe();
    try {
        pipe.open(3);
        await pipe.write(engine.encodeString(json + '\n'));
        await pipe.shutdown();
    } finally {
        pipe.close();
    }
}
