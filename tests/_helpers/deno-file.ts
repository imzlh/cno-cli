export async function withFile<T>(file: Deno.FsFile, run: (file: Deno.FsFile) => T | Promise<T>): Promise<T> {
    try {
        return await run(file);
    } finally {
        file.close();
    }
}
