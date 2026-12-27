import { strict as assert } from "node:assert";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import {
    RemoteSessionControl,
    type RemotePlanReview,
    type RemoteSessionConnection,
    type RemoteSessionRequest,
    type RemoteSessionResponse,
} from "@runwield/session-runtime/remote";
import type { PlanReviewImages } from "@runwield/session-runtime/persistence";
import { startRemoteControlService } from "../control.ts";
import type { ResolvedRemoteTarget } from "../target.ts";

export async function postSessionRequest(
    connection: RemoteSessionConnection,
    request: RemoteSessionRequest,
    credential = connection.credential,
) {
    return await fetch(`${connection.baseUrl}/session/request`, {
        method: "POST",
        headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
        body: JSON.stringify(request),
    });
}

export function sessionChannel(control: RemoteSessionControl, operation: string) {
    const connection = control.sessionConnection(operation);
    const request = (kind: RemoteSessionRequest["kind"], sequence: number, contents = ""): RemoteSessionRequest => ({
        operation,
        kind,
        sequence,
        contents,
    });
    return {
        operation,
        connection,
        request,
        async send(kind: RemoteSessionRequest["kind"], sequence: number, contents = "") {
            const response = await postSessionRequest(connection, request(kind, sequence, contents));
            if (response.status !== 200)
                throw new Error(`${kind} refused (${response.status}): ${await response.text()}`);
            return (await response.json()) as RemoteSessionResponse;
        },
        close: () => control.close(operation),
    };
}

export async function recordApprovedReview(
    channel: ReturnType<typeof sessionChannel>,
    review: RemotePlanReview,
    approvalImages: PlanReviewImages,
) {
    await channel.send("hydrate", 0);
    await channel.send("plan-review", 1, JSON.stringify(review));
    await channel.send(
        "plan-review",
        2,
        JSON.stringify({
            ...review,
            submission: {
                planId: review.planId,
                operationId: crypto.randomUUID(),
                documentRevision: "a".repeat(64),
                decisionDigest: "b".repeat(64),
            },
            approvalImages,
        } satisfies RemotePlanReview),
    );
}

/** Start a real laptop listener without simulating readiness. */
export async function makeSessionServiceFixture() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "remote-session-channel-")));
    const remoteProject = join(root, "remote-project");
    const mount = join(root, "mount");
    const home = join(root, "remote-home");
    for (const directory of [remoteProject, mount, home]) await mkdir(directory);
    const baseDir = join(root, "laptop-history");
    const target: ResolvedRemoteTarget = {
        host: { hostname: "save-tests.example", user: "tester", port: 22, hostKeyFingerprint: "SHA256:fixture" },
        cwd: remoteProject,
        home,
        os: "Linux",
        arch: "x86_64",
        gitRoot: null,
        gitDir: null,
        gitCommonDir: null,
        primaryRoot: null,
        isWorktree: false,
    };
    const identity = { buildId: "a".repeat(64), protocol: 1 };
    const store = openFileSessionStore({ baseDir });
    const service = startRemoteControlService(identity, { target, baseDir, targetLabel: "save fixture" });
    const control = new RemoteSessionControl(service);
    const baseUrl = `http://127.0.0.1:${service.port}`;
    let health = Promise.resolve();
    async function post(path: string, body: string, credential = service.credential) {
        return await fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
            body,
        });
    }
    async function requireOk(path: string, body: string) {
        const response = await post(path, body);
        assert.equal(response.status, 200, await response.text());
    }
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    async function ready() {
        await requireOk("/handshake", JSON.stringify(identity));
        await requireOk("/readiness", "");
        heartbeat ??= setInterval(() => {
            health = health.then(() => requireOk("/health", "")).catch(() => {});
        }, 250);
    }
    async function close() {
        clearInterval(heartbeat);
        await health;
        await service.close();
        store.close();
        await rm(root, { recursive: true });
    }
    return { root, baseDir, baseUrl, remoteProject, mount, home, store, service, control, post, ready, close };
}

/** Use the same authenticated admission and save requests as a connected runtime. */
export async function makeSaveChannelFixture() {
    const f = await makeSessionServiceFixture();
    const { store, control } = f;
    const sessionId = crypto.randomUUID();
    try {
        await f.ready();
        const initialChannel = sessionChannel(control, await control.create(sessionId));
        const segment = store.getCurrentSessionSegment(sessionId);
        assert.ok(segment);
        const initial = store.readSessionTranscript(segment);
        return {
            ...f,
            sessionId,
            segment,
            initial,
            initialChannel,
            async begin() {
                return sessionChannel(control, await control.begin(sessionId));
            },
            read: () => store.readSessionTranscript(segment),
        };
    } catch (error) {
        await f.close();
        throw error;
    }
}
