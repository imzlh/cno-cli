export function withDatabase<T extends { close(): void }>(db: T, run: (db: T) => void): void {
    try {
        run(db);
    } finally {
        db.close();
    }
}
