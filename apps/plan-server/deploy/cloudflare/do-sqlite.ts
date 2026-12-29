import {
    runRemoteMigrations,
    type RemoteDatabase,
    type RemoteSqlRow,
    type RemoteSqlValue,
} from "../../server/remote-sql.ts";

export interface CloudflareSqlCursor {
    toArray(): RemoteSqlRow[];
}

export interface CloudflareSqlStorage {
    exec(query: string, ...bindings: RemoteSqlValue[]): CloudflareSqlCursor;
}

export interface CloudflareDurableObjectStorage {
    sql: CloudflareSqlStorage;
    transactionSync<T>(callback: () => T): T;
}

export function openDurableObjectRemoteDatabase(storage: CloudflareDurableObjectStorage): RemoteDatabase {
    const database: RemoteDatabase = {
        handle: {
            exec(sql) {
                storage.sql.exec(sql).toArray();
            },
            prepare(sql) {
                return {
                    get: (...bindings) => storage.sql.exec(sql, ...bindings).toArray()[0],
                    all: (...bindings) => storage.sql.exec(sql, ...bindings).toArray(),
                    run(...bindings) {
                        storage.sql.exec(sql, ...bindings).toArray();
                        // Cloudflare counts index and cascade writes in cursor.rowsWritten.
                        return {
                            changes: Number(storage.sql.exec("SELECT changes() AS changes").toArray()[0].changes),
                        };
                    },
                };
            },
        },
        // Cloudflare owns the connection for the lifetime of the Durable Object.
        close() {},
        transaction: (callback) => storage.transactionSync(callback),
    };
    runRemoteMigrations(database);
    return database;
}
