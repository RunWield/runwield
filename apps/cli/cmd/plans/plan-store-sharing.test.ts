import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setCustomSetting, PLAN_SERVER_URL_SETTING_KEY } from "@runwield/pi-ai/settings";
import { planBodyHash, openPlanStore } from "@runwield/plan-store";
import {
    createCollaborationClient,
    encryptJsonPayload,
    importContentKey,
    normalizeSharedSpaceMetadata,
    parseCollaborationUrl,
    SYSTEM_COLLABORATION_FETCH,
} from "@runwield/plan-server";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { serveHttp } from "@runwield/resources/http-server";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { createRemoteWorkspaceApp } from "../../../plan-server/server.ts";
import { runPlansCommand } from "./index.ts";
import { unsharePlan } from "./unshare.ts";

test("Plans CLI shares, pushes, pulls and unshares through the public Plan Store", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = getCwd();
        const directory = await mkdtemp(join(tmpdir(), "runwield-plans-cli-sharing-"));
        const source = join(directory, "source");
        const target = join(directory, "target");
        await mkdir(source);
        await mkdir(target);
        const app = createRemoteWorkspaceApp({
            mode: "remote",
            dbPath: join(directory, "remote.sqlite"),
            retentionDays: 7,
        });
        const handler = app.handler();
        let droppedSpaceId: string | undefined;
        const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
            const response = await handler(request);
            if (response.status === 201 && new URL(request.url).pathname === "/api/spaces/replay" && !droppedSpaceId) {
                const created = normalizeSharedSpaceMetadata(await response.clone().json());
                droppedSpaceId = created.spaceId;
                return new Response("Lost create reply.", { status: 502 });
            }
            return response;
        });
        const originalLog = console.log;
        const logs: string[] = [];
        try {
            process.chdir(source);
            const project = await projects.open(source);
            const { plans } = openPlanStore(project);
            const plan = await plans.import({ name: "review-plan", body: "# First revision" });
            console.log = (...args) => logs.push(args.join(" "));
            const serverUrl = `http://127.0.0.1:${server.addr.port}`;
            await setCustomSetting(PLAN_SERVER_URL_SETTING_KEY, serverUrl, "project", source);
            await assert.rejects(() => runPlansCommand(["share", plan.id]), /502/);
            const originalSpaceId = droppedSpaceId;
            assert.ok(originalSpaceId);
            assert.equal(app.adapter.getSharedSpace(originalSpaceId).planId, plan.id);
            await runPlansCommand(["share", plan.id]);
            const reviewerIndex = logs.findIndex((line) => line.trimStart().startsWith("Reviewer URL"));
            const maintainerIndex = logs.findIndex((line) => line.trimStart().startsWith("Maintainer URL"));
            assert.ok(reviewerIndex >= 0 && maintainerIndex >= 0 && reviewerIndex !== maintainerIndex);
            const reviewerUrl = logs[reviewerIndex + 1];
            const maintainerUrl = logs[maintainerIndex + 1];
            assert.ok(reviewerUrl && maintainerUrl && reviewerUrl !== maintainerUrl);
            const reviewer = parseCollaborationUrl(reviewerUrl);
            const maintainer = parseCollaborationUrl(maintainerUrl);
            assert.equal(reviewer.role, "reviewer");
            assert.equal(maintainer.role, "maintainer");
            assert.equal(reviewer.spaceId, originalSpaceId);
            assert.equal(maintainer.spaceId, originalSpaceId);
            assert.ok(reviewer.bearerCapability !== maintainer.bearerCapability);
            assert.ok(reviewer.contentKey === maintainer.contentKey);
            await app.adapter.verifyCapability(originalSpaceId, maintainer.bearerCapability, "maintainer");
            await assert.rejects(
                () => app.adapter.verifyCapability(originalSpaceId, reviewer.bearerCapability, "maintainer"),
                /authorized/,
            );
            assert.ok(logs.some((line) => line.includes("Inactivity retention")));

            await plans.write({
                id: plan.id,
                expectedHash: planBodyHash((await plans.get(plan.id)).body),
                body: "# Latest revision",
            });
            await runPlansCommand(["push", plan.id]);
            await runPlansCommand(["push", plan.id]);
            assert.equal(app.adapter.getSharedSpace(originalSpaceId).latestRevision, 2);
            const reviewerClient = createCollaborationClient({
                serverUrl,
                bearerCapability: reviewer.bearerCapability,
                fetch: SYSTEM_COLLABORATION_FETCH,
            });
            const comment = "Add a recovery step for interrupted saves.";
            const ciphertext = await encryptJsonPayload(
                {
                    schemaVersion: 1,
                    type: "global_comment",
                    displayName: "Reviewer",
                    body: comment,
                },
                await importContentKey(reviewer.contentKey),
            );
            await reviewerClient.appendComment(originalSpaceId, 2, { ciphertext });
            process.chdir(target);
            const previousLogCount = logs.length;
            await runPlansCommand(["pull", maintainerUrl, "--to", "my-review"]);
            const targetProject = await projects.open(target);
            const imported = await openPlanStore(targetProject).plans.get("my-review");
            assert.equal(imported.body, "# Latest revision");
            assert.notEqual(imported.id, plan.id);
            assert.ok(logs.slice(previousLogCount).some((line) => line.includes(comment)));
            assert.ok(logs.slice(previousLogCount).some((line) => line.includes("Inactivity retention")));

            process.chdir(source);
            await assert.rejects(
                () =>
                    unsharePlan({
                        target: plan.id,
                        confirm(message) {
                            assert.ok(message.includes(serverUrl));
                            assert.ok(message.includes(originalSpaceId));
                            assert.ok(message.includes("Revision 2 is open"));
                            return false;
                        },
                    }),
                /Unshare canceled/,
            );
            await runPlansCommand(["unshare", plan.id, "--force"]);
            assert.throws(() => app.adapter.getSharedSpace(originalSpaceId), /not found/i);
            assert.equal((await plans.get(plan.id)).body, "# Latest revision");
        } finally {
            console.log = originalLog;
            process.chdir(cwd);
            await server.shutdown();
            app.adapter.close();
            await rm(directory, { recursive: true });
        }
    });
});
