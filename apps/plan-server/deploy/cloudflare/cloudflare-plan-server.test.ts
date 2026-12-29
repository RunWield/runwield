import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "@runwield/resources/sqlite";
import {
    encryptJsonPayload,
    hashCapability,
    importContentKey,
    SHARED_SPACE_IDEMPOTENCY_HEADER,
    openPlanServerConnection,
} from "@runwield/plan-server/transport";
import type { RemoteSqlValue } from "../../server/remote-sql.ts";
import { openDurableObjectRemoteDatabase } from "./do-sqlite.ts";
import worker, { PlanServerDurableObject } from "./worker.ts";

function localObject() {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    let alarm: number | Date | null = null;
    const state: ConstructorParameters<typeof PlanServerDurableObject>[0] = {
        blockConcurrencyWhile: (callback) => callback(),
        storage: {
            sql: {
                exec(sql, ...bindings: RemoteSqlValue[]) {
                    assert.doesNotMatch(sql, /^\s*(PRAGMA|BEGIN|ROLLBACK|COMMIT)\b/i);
                    return {
                        toArray() {
                            if (!bindings.length && !/^\s*SELECT\b/i.test(sql)) {
                                sqlite.exec(sql);
                                return [];
                            }
                            const rows = sqlite
                                .prepare(sql)
                                .all(
                                    ...bindings.map((value) =>
                                        value instanceof ArrayBuffer ? new Uint8Array(value) : value,
                                    ),
                                );
                            return rows.map((row) =>
                                Object.fromEntries(
                                    Object.entries(row).map(([name, value]) => {
                                        if (typeof value === "bigint") return [name, Number(value)];
                                        if (value instanceof Uint8Array) return [name, new Uint8Array(value).buffer];
                                        return [name, value];
                                    }),
                                ),
                            );
                        },
                    };
                },
            },
            transactionSync(callback) {
                sqlite.exec("BEGIN IMMEDIATE");
                try {
                    const result = callback();
                    sqlite.exec("COMMIT");
                    return result;
                } catch (error) {
                    sqlite.exec("ROLLBACK");
                    throw error;
                }
            },
            setAlarm(time) {
                alarm = time;
                return Promise.resolve();
            },
            deleteAlarm() {
                alarm = null;
                return Promise.resolve();
            },
        },
    };
    return { sqlite, state, getAlarm: () => alarm };
}

const origin = "http://plan-server.test";

function requestWorker(object: PlanServerDurableObject) {
    return async (path: string, status: number, init?: RequestInit) => {
        const response = await worker.fetch(new Request(`${origin}${path}`, init), {
            PLAN_SERVER_DO: {
                getByName(name) {
                    assert.equal(name, "default");
                    return object;
                },
            },
            ASSETS: {
                fetch(request) {
                    assert.equal(request.url, `${origin}/review.html`);
                    assert.equal(request.method, "GET");
                    return Promise.resolve(new Response("static review", { headers: { "content-type": "text/html" } }));
                },
            },
        });
        assert.equal(response.status, status, `${init?.method ?? "GET"} ${path}`);
        return response;
    };
}

function post<Body>(body: Body, bearer?: string, requestId?: string): RequestInit {
    const headers = new Headers({ "content-type": "application/json" });
    if (bearer) headers.set("authorization", `Bearer ${bearer}`);
    if (requestId) headers.set(SHARED_SPACE_IDEMPOTENCY_HEADER, requestId);
    return { method: "POST", headers, body: JSON.stringify(body) };
}

function encryptedSpace() {
    const plan = { planId: "plan-1", title: "Private Plan title", metadata: {}, body: "Private Plan body" };
    return openPlanServerConnection(origin).prepareSharedSpace(plan);
}

test("WS-SHARE-1: DO SQL counts direct writes and rolls back variadic-bound statements", () => {
    const { state, sqlite } = localObject();
    try {
        const database = openDurableObjectRemoteDatabase(state.storage);
        const { handle } = database;
        handle.exec(
            "CREATE TABLE parent (id INTEGER PRIMARY KEY, value TEXT); CREATE TABLE child (id INTEGER REFERENCES parent(id) ON DELETE CASCADE)",
        );
        const insert = handle.prepare("INSERT INTO parent VALUES (?, ?)");
        assert.throws(
            () =>
                database.transaction(() => {
                    insert.run(1, "aborted");
                    throw new Error("abort transaction");
                }),
            /abort transaction/,
        );
        assert.equal(handle.prepare("SELECT value FROM parent WHERE id = ?").get(1), undefined);
        database.transaction(() => {
            assert.equal(insert.run(2, "saved").changes, 1);
            handle.prepare("INSERT INTO child VALUES (?)").run(2);
        });
        assert.deepEqual(handle.prepare("SELECT value FROM parent").all(), [{ value: "saved" }]);
        assert.equal(handle.prepare("DELETE FROM parent WHERE id = ?").run(2).changes, 1);
        assert.deepEqual(handle.prepare("SELECT * FROM child").all(), []);
    } finally {
        sqlite.close();
    }
});

test("WS-SHARE-1: Worker and Durable Object serve the encrypted Shared Space lifecycle", async () => {
    const { state, sqlite } = localObject();
    const request = requestWorker(new PlanServerDurableObject(state, {}));
    try {
        for (const path of ["/healthz", "/readyz"]) {
            assert.deepEqual(await (await request(path, 200)).json(), { ok: true, mode: "remote" });
        }
        for (const path of ["/", "/plans", "/p/a/b", "/p/", "/api/plans"]) {
            const response = await request(path, 404);
            assert.equal(response.headers.get("cache-control"), "no-store");
        }
        const assets = await request("/p/space-1", 200);
        assert.equal(await assets.text(), "static review");
        assert.equal(assets.headers.get("x-content-type-options"), "nosniff");
        assert.equal(assets.headers.get("referrer-policy"), "no-referrer");
        assert.equal(assets.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");

        const { createPayload, reviewerCapability, maintainerCapability, contentKey } = await encryptedSpace();
        const requestId = crypto.randomUUID();
        const create = post(createPayload, undefined, requestId);
        await request("/api/spaces", 400, create);
        const created = await (await request("/api/spaces/replay", 201, create)).json();
        assert.deepEqual(await (await request("/api/spaces/replay", 201, create)).json(), created);
        await request("/api/spaces/replay", 409, post({ ...createPayload, planId: "changed" }, undefined, requestId));
        const path = `/api/spaces/${created.spaceId}`;
        const reviewer = { headers: { authorization: `Bearer ${reviewerCapability}` } };
        await request(path, 401);
        await request(path, 403, { headers: { authorization: "Bearer wrong" } });
        assert.deepEqual(await (await request(path, 200, reviewer)).json(), created);
        const revisionOne = await (await request(`${path}/revisions/1`, 200, reviewer)).json();
        assert.equal(revisionOne.revision.payloadCiphertext, createPayload.initialRevision.payloadCiphertext);

        const key = await importContentKey(contentKey);
        const payloadCiphertext = await encryptJsonPayload({ body: "New private Plan body" }, key);
        const append = { payloadCiphertext, expectedRevision: 2 };
        await request(`${path}/revisions`, 403, post(append, reviewerCapability));
        await request(`${path}/revisions`, 201, post(append, maintainerCapability));
        await request(`${path}/revisions`, 409, post(append, maintainerCapability));
        const ciphertext = await encryptJsonPayload({ body: "Private comment text" }, key);
        const { comment } = await (
            await request(`${path}/revisions/2/comments`, 201, post({ ciphertext }, reviewerCapability))
        ).json();
        assert.equal(comment.ciphertext, ciphertext);
        assert.deepEqual(await (await request(`${path}/revisions/1/comments`, 200, reviewer)).json(), { comments: [] });
        assert.deepEqual(await (await request(`${path}/revisions/2/comments`, 200, reviewer)).json(), {
            comments: [comment],
        });
        for (const action of ["resolve", "reopen"]) {
            const changed = await request(
                `${path}/comments/${comment.id}/state`,
                200,
                post({ action }, reviewerCapability),
            );
            assert.equal((await changed.json()).comment.resolved, action === "resolve");
        }
        assert.deepEqual(sqlite.prepare("SELECT ciphertext FROM space_comments").all(), [{ ciphertext }]);
        assert.deepEqual(sqlite.prepare("SELECT payload_ciphertext FROM space_revisions ORDER BY revision").all(), [
            { payload_ciphertext: createPayload.initialRevision.payloadCiphertext },
            { payload_ciphertext: payloadCiphertext },
        ]);
        assert.deepEqual(
            sqlite.prepare("SELECT capability_hash FROM space_capabilities WHERE scope = 'reviewer'").get(),
            {
                capability_hash: await hashCapability(reviewerCapability),
            },
        );
        await request(`${path}/lifecycle`, 200, post({ action: "close" }, maintainerCapability));
        const expected = { planId: createPayload.planId, latestRevision: 2, status: "closed" };
        await request(
            `${path}/lifecycle`,
            412,
            post({ action: "delete-if-current", expected: { ...expected, latestRevision: 1 } }, maintainerCapability),
        );
        await request(`${path}/lifecycle`, 200, post({ action: "delete-if-current", expected }, maintainerCapability));
        await request(path, 404, reviewer);
        await request("/api/spaces/replay", 410, create);
    } finally {
        sqlite.close();
    }
});

test("WS-SHARE-1: retention schedules the earliest expiry, advances after cleanup, and clears when disabled", async () => {
    const { state, sqlite, getAlarm } = localObject();
    const durableObject = new PlanServerDurableObject(state, { RUNWIELD_REMOTE_RETENTION_DAYS: "1" });
    const request = requestWorker(durableObject);
    try {
        await request("/readyz", 200);
        assert.equal(getAlarm(), null);
        const { createPayload, reviewerCapability } = await encryptedSpace();
        const create = post(createPayload, undefined, crypto.randomUUID());
        const first = await (await request("/api/spaces/replay", 201, create)).json();
        assert.equal(getAlarm(), Date.parse(first.expiresAt));
        const next = await (
            await request("/api/spaces/replay", 201, post(createPayload, undefined, crypto.randomUUID()))
        ).json();
        assert.equal(getAlarm(), Date.parse(first.expiresAt));
        sqlite
            .prepare("UPDATE shared_spaces SET expires_at = ? WHERE id = ?")
            .run("2000-01-01T00:00:00.000Z", first.spaceId);
        await durableObject.alarm();
        assert.equal(getAlarm(), Date.parse(next.expiresAt));
        await request(`/api/spaces/${first.spaceId}`, 404, {
            headers: { authorization: `Bearer ${reviewerCapability}` },
        });
        await request("/api/spaces/replay", 410, create);
        const disabled = requestWorker(new PlanServerDurableObject(state, {}));
        const remaining = await (
            await disabled(`/api/spaces/${next.spaceId}`, 200, {
                headers: { authorization: `Bearer ${reviewerCapability}` },
            })
        ).json();
        assert.equal(remaining.expiresAt, undefined);
        assert.equal(getAlarm(), null);
    } finally {
        sqlite.close();
    }
});
