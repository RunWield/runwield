import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { planBodyHash, approvalHash, openPlanStore } from "@runwield/plan-store";
import {
    createCollaborationClient,
    decryptJsonPayload,
    encryptJsonPayload,
    importContentKey,
    openPlanSharing,
    parseCollaborationUrl,
    SYSTEM_COLLABORATION_FETCH,
} from "@runwield/plan-server";
import { serveHttp } from "@runwield/resources/http-server";
import { createRemoteWorkspaceApp } from "./server.ts";

test("Plans keep their IDs and local edits as reviewers use the real Plan Server", async () => {
    const root = await mkdtemp(join(tmpdir(), "runwield-plan-sharing-"));
    const app = createRemoteWorkspaceApp({ mode: "remote", dbPath: join(root, "remote.sqlite") });
    const handler = app.handler();
    let dropCreateReply = true;
    let dropPushReply = false;
    let reportSpaceGone = false;
    const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
        const response = await handler(request);
        const url = new URL(request.url);
        if (response.status === 201 && dropCreateReply && url.pathname === "/api/spaces/replay") {
            dropCreateReply = false;
            return new Response("Lost create reply.", { status: 502 });
        }
        if (
            response.status === 200 &&
            reportSpaceGone &&
            request.method === "GET" &&
            /^\/api\/spaces\/[^/]+$/.test(url.pathname)
        ) {
            reportSpaceGone = false;
            return Response.json(
                { error: "not_found", message: "Shared Space not found or deleted." },
                { status: 404 },
            );
        }
        if (response.status === 201 && dropPushReply && url.pathname.endsWith("/revisions")) {
            dropPushReply = false;
            return new Response("Lost push reply.", { status: 502 });
        }
        return response;
    });
    try {
        const serverUrl = `http://127.0.0.1:${server.addr.port}`;
        const owner = { id: "owner", root, path: join(root, "owner") };
        const collaborator = { id: "collaborator", root, path: join(root, "collaborator") };
        const { plans } = openPlanStore(owner);
        const { plans: collaboratorPlans } = openPlanStore(collaborator);
        const sharing = openPlanSharing(owner, plans);
        const collaboratorSharing = openPlanSharing(collaborator, collaboratorPlans);
        const original = await plans.import({ name: "private-title", body: "# private draft" });

        await assert.rejects(() => sharing.share(original.id, serverUrl), /502/);
        const shared = await openPlanSharing(owner).share(original.id, serverUrl);
        const repeated = await sharing.share(original.id);
        assert.equal(repeated.spaceId, shared.spaceId);
        assert.equal(repeated.existing, true);
        assert.equal(shared.planId, original.id);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).planId, original.id);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 1);
        await plans.rename(original.id, "renamed-plan");
        await plans.approve(original.id, approvalHash(original.body));
        assert.equal((await sharing.push(original.id)).existing, true);
        const bodyPath = join(owner.path, "plans", "renamed-plan", "body.md");
        await writeFile(bodyPath, "   ");
        await assert.rejects(() => sharing.push(original.id), /body must be a non-empty string/);
        await writeFile(bodyPath, original.body);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 1);
        assert.ok(shared.reviewerUrl);
        const link = parseCollaborationUrl(shared.reviewerUrl);
        const key = await importContentKey(link.contentKey);
        const remoteRevision = app.adapter.getRevision(shared.spaceId, 1);
        assert.ok(remoteRevision.payloadCiphertext);
        assert.equal(remoteRevision.payloadCiphertext.includes("private"), false);
        assert.deepEqual(await decryptJsonPayload(remoteRevision.payloadCiphertext, key), {
            planId: original.id,
            title: original.name,
            body: original.body,
            metadata: { type: "change", status: "draft" },
        });

        const planFiles = join(owner.path, "plans", "renamed-plan");
        const ownerMetadata = await readFile(join(planFiles, `${original.id}.json`), "utf8");
        const ownerBody = await readFile(join(planFiles, "body.md"), "utf8");
        const maintainer = parseCollaborationUrl(shared.maintainerUrl);
        for (const secret of [link.contentKey, link.bearerCapability, maintainer.bearerCapability]) {
            assert.ok(!ownerMetadata.includes(secret));
            assert.ok(!ownerBody.includes(secret));
        }
        const secretsDirectory = join(owner.path, "plan-server");
        const file = (await readdir(secretsDirectory)).find((name) => name.endsWith(".json"));
        assert.ok(file);
        assert.equal((await stat(join(secretsDirectory, file))).mode & 0o077, 0);

        const reviewer = createCollaborationClient({
            serverUrl,
            bearerCapability: link.bearerCapability,
            fetch: SYSTEM_COLLABORATION_FETCH,
        });
        const feedback = "Please describe the failure case.";
        const ciphertext = await encryptJsonPayload(
            {
                schemaVersion: 1,
                type: "global_comment",
                displayName: "Reviewer",
                body: feedback,
            },
            key,
        );
        await reviewer.appendComment(shared.spaceId, 1, { ciphertext });
        await reviewer.appendComment(shared.spaceId, 1, { ciphertext: "invalid" });
        assert.ok(
            app.adapter.listComments(shared.spaceId, 1).every((comment) => !comment.ciphertext.includes(feedback)),
        );

        const imported = await collaboratorSharing.pull(shared.maintainerUrl, { name: "local-copy" });
        assert.equal(imported.action, "created");
        assert.notEqual(imported.planId, original.id);
        assert.equal((await collaboratorSharing.pull(shared.maintainerUrl)).planId, imported.planId);
        assert.equal(imported.unreadableCommentCount, 1);
        assert.ok(imported.comments.some((comment) => comment.readable && comment.body === feedback));
        assert.equal((await collaboratorSharing.push(imported.planId)).existing, true);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 1);

        const secondBody = "# owner updated draft";
        await plans.write({
            id: original.id,
            expectedHash: planBodyHash((await plans.get(original.id)).body),
            body: secondBody,
        });
        assert.equal((await sharing.pull(original.id)).plan.body, secondBody);
        dropPushReply = true;
        await assert.rejects(() => sharing.push(original.id), /502/);
        const pushed = await openPlanSharing(owner).push(original.id);
        assert.equal(pushed.revision, 2);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 2);

        await collaboratorPlans.write({
            id: imported.planId,
            body: "# unpushed changes",
            expectedHash: planBodyHash(original.body),
        });
        await assert.rejects(() => collaboratorSharing.push(imported.planId), /newer revision/);
        await assert.rejects(() => collaboratorSharing.pull(imported.planId), /both changed/);
        assert.equal((await collaboratorPlans.get(imported.planId)).body, "# unpushed changes");
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 2);
        await collaboratorPlans.write({
            id: imported.planId,
            body: original.body,
            expectedHash: planBodyHash("# unpushed changes"),
        });
        const refreshed = await collaboratorSharing.pull(imported.planId);
        assert.equal(refreshed.plan.id, imported.planId);
        assert.equal(refreshed.plan.body, secondBody);

        await plans.write({
            id: original.id,
            expectedHash: planBodyHash((await plans.get(original.id)).body),
            body: "# latest draft",
        });
        await assert.rejects(
            () =>
                sharing.unshare(original.id, {
                    async confirm(confirmation) {
                        assert.equal(confirmation.serverUrl, serverUrl);
                        assert.equal(confirmation.spaceId, shared.spaceId);
                        assert.equal(confirmation.status, "open");
                        assert.equal(confirmation.revision, 2);
                        await sharing.push(original.id);
                        return true;
                    },
                }),
            /changed after unshare confirmation/i,
        );
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).latestRevision, 3);
        await assert.rejects(() => sharing.unshare(original.id, { confirm: () => false }), /canceled/);
        reportSpaceGone = true;
        await assert.rejects(
            () =>
                sharing.unshare(original.id, {
                    confirm(confirmation) {
                        assert.equal(confirmation.status, "gone");
                        assert.equal(confirmation.revision, 3);
                        return true;
                    },
                }),
            /changed after unshare confirmation/i,
        );
        assert.equal((await sharing.share(original.id)).spaceId, shared.spaceId);

        await plans.delete(original.id);
        const rebound = await sharing.pull(shared.maintainerUrl, { name: "recovered-plan" });
        assert.notEqual(rebound.planId, original.id);
        assert.equal((await sharing.pull(shared.maintainerUrl)).planId, rebound.planId);
        assert.equal((await sharing.share(rebound.planId)).reviewerUrl, shared.reviewerUrl);
        assert.equal((await sharing.push(rebound.planId)).existing, true);
        assert.equal(app.adapter.getSharedSpace(shared.spaceId).planId, original.id);
        await sharing.unshare(rebound.planId);
        await assert.rejects(() => reviewer.getSharedSpace(shared.spaceId), /404/);
        await assert.rejects(() => sharing.push(rebound.planId), /no saved Shared Space/);
        assert.equal((await plans.get(rebound.planId)).body, "# latest draft");
    } finally {
        await server.shutdown();
        app.adapter.close();
        await rm(root, { recursive: true });
    }
});
