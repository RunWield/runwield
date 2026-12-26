import { planBodyHash } from "@runwield/plan-store";
import { test, expect } from "bun:test";
import { openPlanSharing } from "@runwield/plan-server";
import { withCollaborationServer } from "./collaboration-command-test-fixture.ts";
import { planCommandFixture } from "./plans-command-test-fixture.ts";

test("incomplete sharing commands leave the Plan and Project unchanged", async () => {
    const { plans, run } = await planCommandFixture();
    const plan = await plans.write({ name: "proposal", body: "For review" });
    for (const command of ["share", "push", "pull", "unshare"]) {
        await expect(run(command)).rejects.toThrow("Missing");
        await expect(run(command, plan.id, "other")).rejects.toThrow("Unexpected");
    }
    expect(await plans.get(plan.id)).toEqual(plan);
});

test("a second maintainer can pull into another Project and cannot overwrite independent edits", async () => {
    await withCollaborationServer(async ({ serverUrl, adapter }) => {
        const original = await planCommandFixture();
        const other = await planCommandFixture();
        const one = openPlanSharing(original.project);
        const two = openPlanSharing(other.project);
        const plan = await original.plans.write({ name: "share", body: "First revision" });
        const shared = await one.share(plan.id, serverUrl);
        await expect(two.pull(shared.reviewerUrl!)).rejects.toThrow("maintainer URL");
        expect(await other.plans.list()).toHaveLength(0);
        const imported = await two.pull(shared.maintainerUrl, { name: "imported" });
        expect(imported.plan.id).not.toBe(plan.id);
        expect(imported.plan.name).toBe("imported");
        await original.plans.write({
            id: plan.id,
            expectedHash: planBodyHash((await original.plans.get(plan.id)).body),
            body: "Source edit",
        });
        await other.plans.write({
            id: imported.plan.id,
            expectedHash: planBodyHash((await other.plans.get(imported.plan.id)).body),
            body: "Independent edit",
        });
        await original.run("push", plan.id);
        await expect(other.run("pull", imported.plan.id)).rejects.toThrow("both changed");
        await expect(other.run("push", imported.plan.id)).rejects.toThrow("Pull before pushing");
        expect((await other.plans.get(imported.plan.id)).body).toBe("Independent edit");
        expect(adapter.getSharedSpace(shared.spaceId).latestRevision).toBe(2);
        await other.plans.write({
            id: imported.plan.id,
            expectedHash: planBodyHash((await other.plans.get(imported.plan.id)).body),
            body: plan.body,
        });
        await other.run("pull", imported.plan.id);
        expect((await other.plans.get(imported.plan.id)).body).toBe("Source edit");
        await original.run("unshare", plan.id, "--force");
        expect(
            (await two.unshare(imported.plan.id, { confirm: ({ alreadyDeleted }) => alreadyDeleted })).alreadyDeleted,
        ).toBe(true);
        expect(await other.plans.list()).toHaveLength(1);
    });
});

test("stale unshare approval cannot remove a replacement share and conflicting server choices are rejected", async () => {
    await withCollaborationServer(async ({ serverUrl, adapter }) => {
        const { project, plans } = await planCommandFixture();
        const sharing = openPlanSharing(project);
        const plan = await plans.write({ name: "feature", body: "Review this" });
        const first = await sharing.share(plan.id, serverUrl);
        await expect(sharing.push(plan.id, { serverUrl: "http://localhost:1" })).rejects.toThrow("differs");
        await expect(
            sharing.unshare(plan.id, {
                confirm: async (confirmation) => {
                    expect(confirmation.spaceId).toBe(first.spaceId);
                    await sharing.unshare(plan.id);
                    await sharing.share(plan.id, serverUrl);
                    return true;
                },
            }),
        ).rejects.toThrow("changed after unshare confirmation");
        const current = await sharing.share(plan.id, serverUrl);
        expect(current.existing).toBe(true);
        expect(current.spaceId).not.toBe(first.spaceId);
        expect(adapter.getSharedSpace(current.spaceId).latestRevision).toBe(1);
        await plans.archive(plan.id);
        await expect(sharing.push(plan.id)).rejects.toThrow("Restore");
        await expect(sharing.share(plan.id, serverUrl)).rejects.toThrow("Restore");
    });
});

test("an HTTP redirect cannot send a sharing request to a different server", async () => {
    let forwarded = 0;
    await withCollaborationServer(
        async ({ serverUrl }) => {
            const { plans, project } = await planCommandFixture();
            const plan = await plans.write({ name: "feature", body: "Private text" });
            await expect(openPlanSharing(project).share(plan.id, serverUrl)).rejects.toThrow();
            expect(forwarded).toBe(0);
            expect((await plans.get(plan.id)).body).toBe("Private text");
        },
        (request) => {
            if (new URL(request.url).pathname === "/forwarded") forwarded++;
            return Response.redirect(new URL("/forwarded", request.url), 307);
        },
    );
});
