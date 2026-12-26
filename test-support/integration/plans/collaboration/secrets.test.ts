import { planBodyHash } from "@runwield/plan-store";
import { test, expect } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openPlanSharing } from "@runwield/plan-server";
import { withCollaborationServer } from "../../../../apps/cli/cmd/plans/collaboration-command-test-fixture.ts";
import { planCommandFixture } from "../../../../apps/cli/cmd/plans/plans-command-test-fixture.ts";

function shareFile(projectPath: string, id: string) {
    return join(projectPath, "plan-server", createHash("sha256").update(id).digest("hex") + ".json");
}

test("concurrent shares keep separate private credentials outside the checkout and the Plan", async () => {
    await withCollaborationServer(async ({ serverUrl }) => {
        const { project, plans, root } = await planCommandFixture();
        const first = await plans.write({ name: "first", body: "one" });
        const second = await plans.write({ name: "second", body: "two" });
        const sharing = openPlanSharing(project);
        const [a, b] = await Promise.all([sharing.share(first.id, serverUrl), sharing.share(second.id, serverUrl)]);
        expect(a.spaceId).not.toBe(b.spaceId);
        for (const [plan, share] of [
            [first, a],
            [second, b],
        ] as const) {
            const file = shareFile(project.path, plan.id);
            const state = await readFile(file, "utf8");
            const values: { maintainerCapability: string; contentKey: string; spaceId: string } = JSON.parse(state);
            expect(values.spaceId).toBe(share.spaceId);
            if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
            for (const secret of [values.maintainerCapability, values.contentKey]) {
                expect(secret.length).toBeGreaterThan(10);
                expect(JSON.stringify(await plans.get(plan.id))).not.toContain(secret);
                expect(await readFile(join(root, ".wld", "project.json"), "utf8")).not.toContain(secret);
            }
        }
        expect(await readdir(join(root, ".wld"))).toEqual(["project.json"]);
        await sharing.unshare(first.id, { confirm: () => true });
        await expect(stat(shareFile(project.path, first.id))).rejects.toMatchObject({ code: "ENOENT" });
        expect((await openPlanSharing(project).share(second.id, serverUrl)).maintainerUrl).toBe(b.maintainerUrl);
    });
});

test("a damaged credential file stays intact, reports no secret and leaves local Plans usable", async () => {
    await withCollaborationServer(async ({ serverUrl }) => {
        const { project, plans } = await planCommandFixture();
        const plan = await plans.write({ name: "private", body: "local" });
        const sharing = openPlanSharing(project);
        await sharing.share(plan.id, serverUrl);
        const path = shareFile(project.path, plan.id);
        const secret = "PRIVATE_MAINTAINER_CREDENTIAL";
        const damaged = '{"token":"' + secret + '",';
        await writeFile(path, damaged);
        await expect(sharing.push(plan.id)).rejects.toThrow(/sharing state/i);
        await expect(sharing.share(plan.id, serverUrl)).rejects.not.toThrow(secret);
        expect(await readFile(path, "utf8")).toBe(damaged);
        expect(
            (
                await plans.write({
                    id: plan.id,
                    expectedHash: planBodyHash((await plans.get(plan.id)).body),
                    body: "independent",
                })
            ).body,
        ).toBe("independent");
    });
});
