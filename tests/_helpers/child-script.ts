import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function scriptIn(dir: string, name: string, body: string): string {
    const path = join(dir, name);
    writeFileSync(path, body + '\n');
    return path;
}
