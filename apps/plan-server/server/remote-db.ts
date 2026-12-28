import { DatabaseSync, type SqliteRow } from "@runwield/resources/sqlite";
import {
    createRemoteWorkspaceAdapter,
    SYSTEM_REMOTE_WORKSPACE_CLOCK,
    type RemoteRetentionPolicy,
    type RemoteWorkspaceAdapter,
} from "./remote-adapter.ts";
import { runRemoteMigrations, type RemoteDatabase, type RemoteSqlRow, type RemoteSqlValue } from "./remote-sql.ts";

export interface OpenRemoteDatabaseOptions {
    dbPath?: string;
}

export function openRemoteDatabase(options: OpenRemoteDatabaseOptions = {}): RemoteDatabase {
    const db = new DatabaseSync(options.dbPath ?? ":memory:");
    const database: RemoteDatabase = {
        handle: {
            exec: (sql) => db.exec(sql),
            prepare(sql) {
                const statement = db.prepare(sql);
                return {
                    get: (...bindings) => {
                        const row = statement.get(...bindings.map(toNativeBinding));
                        return row && toRemoteRow(row);
                    },
                    all: (...bindings) => statement.all(...bindings.map(toNativeBinding)).map(toRemoteRow),
                    run: (...bindings) => statement.run(...bindings.map(toNativeBinding)),
                };
            },
        },
        close: () => db.close(),
        transaction(callback) {
            db.exec("BEGIN IMMEDIATE");
            try {
                const result = callback();
                db.exec("COMMIT");
                return result;
            } catch (error) {
                db.exec("ROLLBACK");
                throw error;
            }
        },
    };
    try {
        db.exec("PRAGMA foreign_keys = ON");
        if (options.dbPath && options.dbPath !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
        runRemoteMigrations(database);
    } catch (error) {
        db.close();
        throw error;
    }
    return database;
}

export interface OpenRemoteWorkspaceAdapterOptions extends OpenRemoteDatabaseOptions {
    retention?: RemoteRetentionPolicy;
}

export function openRemoteWorkspaceAdapter(options: OpenRemoteWorkspaceAdapterOptions = {}): RemoteWorkspaceAdapter {
    return createRemoteWorkspaceAdapter({
        database: openRemoteDatabase({ dbPath: options.dbPath }),
        retention: options.retention,
        clock: SYSTEM_REMOTE_WORKSPACE_CLOCK,
    });
}

function toNativeBinding(value: RemoteSqlValue) {
    return value instanceof ArrayBuffer ? new Uint8Array(value) : value;
}

function toRemoteRow(row: SqliteRow): RemoteSqlRow {
    const result: RemoteSqlRow = {};
    for (const [name, value] of Object.entries(row)) {
        result[name] =
            value instanceof Uint8Array
                ? new Uint8Array(value).buffer
                : typeof value === "bigint"
                  ? Number(value)
                  : value;
    }
    return result;
}
