import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setCustomSetting, PLAN_SERVER_URL_SETTING_KEY } from "@runwield/pi-ai/settings";
import { openPlanStore } from "@runwield/plan-store";
import { parseCollaborationUrl } from "@runwield/plan-server";
import { projects } from "@runwield/projects";
import { getCwd } from "@runwield/resources/home";
import { serveHttp } from "@runwield/resources/http-server";
import { withProcessGlobalTestLock } from "../../../../test-support/process-global-lock.ts";
import { createRemoteWorkspaceApp } from "../../../plan-server/server.ts";
import { runPlansCommand } from "./index.ts";

test("Plans CLI shares, pushes, pulls and unshares through the public Plan Store", async () => {
    await withProcessGlobalTestLock(async () => {
        const cwd = getCwd();
        const directory = await mkdtemp(join(tmpdir(), "runwield-plans-cli-sharing-"));
        const source = join(directory, "source");
        const target = join(directory, "target");
        await mkdir(source);
        await mkdir(target);
        const app = createRemoteWorkspaceApp({ mode: "remote", dbPath: join(directory, "remote.sqlite") });
        const server = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, app.handler());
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
            await runPlansCommand(["share", plan.id]);
            const url = logs.find((line) => line.startsWith(serverUrl) && line.endsWith("role=maintainer"));
            assert.ok(url);
            const link = parseCollaborationUrl(url);
            assert.equal(app.adapter.getSharedSpace(link.spaceId).planId, plan.id);

            await plans.write({ id: plan.id, body: "# Latest revision" });
            await runPlansCommand(["push", plan.id]);
            await runPlansCommand(["push", plan.id]);
            assert.equal(app.adapter.getSharedSpace(link.spaceId).latestRevision, 2);
            process.chdir(target);
            await runPlansCommand(["pull", url, "--to", "my-review"]);
            const targetProject = await projects.open(target);
            const imported = await openPlanStore(targetProject).plans.get("my-review");
            assert.equal(imported.body, "# Latest revision");
            assert.notEqual(imported.id, plan.id);
            assert.ok(logs.some((line) => line.includes("There are no comments on this revision.")));

            process.chdir(source);
            await runPlansCommand(["unshare", plan.id, "--force"]);
            assert.throws(() => app.adapter.getSharedSpace(link.spaceId), /not found/i);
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
