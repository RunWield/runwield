import {
    REMOTE_SCHEMA_V1_SQL,
    REMOTE_SCHEMA_V2_SQL,
    REMOTE_SCHEMA_V3_SQL,
    REMOTE_SCHEMA_VERSION,
} from "./remote-schema.ts";

export type RemoteSqlValue = string | number | null | ArrayBuffer;
export type RemoteSqlRow = Record<string, RemoteSqlValue>;

export interface RemoteSqlRunResult {
    changes: number | bigint;
}

export interface RemoteSqlStatement {
    get(...bindings: RemoteSqlValue[]): RemoteSqlRow | undefined;
    all(...bindings: RemoteSqlValue[]): RemoteSqlRow[];
    run(...bindings: RemoteSqlValue[]): RemoteSqlRunResult;
}

export interface RemoteSqlHandle {
    exec(sql: string): void;
    prepare(sql: string): RemoteSqlStatement;
}

export interface RemoteDatabase {
    handle: RemoteSqlHandle;
    close(): void;
    transaction<T>(callback: () => T): T;
}

export function runRemoteMigrations(database: RemoteDatabase): void {
    const db = database.handle;
    database.transaction(() => {
        db.exec(REMOTE_SCHEMA_V1_SQL);
        const latestVersion = getLatestSchemaVersion(db);
        if (latestVersion > REMOTE_SCHEMA_VERSION) {
            throw new Error(
                `Remote Workspace database schema ${latestVersion} is newer than supported schema ${REMOTE_SCHEMA_VERSION}.`,
            );
        }
        recordMigration(db, 1);
        if (latestVersion < 2) {
            db.exec(REMOTE_SCHEMA_V2_SQL);
            recordMigration(db, 2);
        }
        if (latestVersion < 3) {
            db.exec(REMOTE_SCHEMA_V3_SQL);
            recordMigration(db, 3);
        }
    });
}

function getLatestSchemaVersion(db: RemoteSqlHandle): number {
    const row = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
    return Number(row?.version ?? 0);
}

function recordMigration(db: RemoteSqlHandle, version: number): void {
    const row = db.prepare("SELECT version FROM schema_migrations WHERE version = ?").get(version);
    if (row) return;
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(
        version,
        new Date().toISOString(),
    );
}
