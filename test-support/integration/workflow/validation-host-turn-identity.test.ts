import { test } from "node:test";
import { writeFile as fsWriteFile, utimes as fsUtimes, readFile as fsReadFile } from "node:fs/promises";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { join } from "node:path";
import { git } from "../../git-test-fixture.ts";
import { approvalHash } from "@runwield/plan-store";
import { coverage, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";

test("review identity uses actual file contents even when Git's cached stat data still matches", async () => {
    const fixture = await hostFixture();
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
        const path = join(fixture.cwd, "implementation.ts");
        const time = new Date("2025-01-01T00:00:00.000Z");
        await git(fixture.cwd, ["config", "core.trustctime", "false"]);
        await fsUtimes(path, time, time);
        await git(fixture.cwd, ["add", "implementation.ts"]);
        const reviewer = hostRequest(await fixture.processTurn(), "reviewer");
        const plan = await fixture.store.plans.get(fixture.planId);
        const original = await fsReadFile(path, "utf8");
        const changed = original.replace("value = 1", "value = 2");
        assertNotEquals(changed, original);
        assertEquals(changed.length, original.length);
        await fsWriteFile(path, changed);
        await fsUtimes(path, time, time);
        const result = await fixture.processTurn({
            kind: "reviewer",
            identity: reviewer.identity,
            outcome: { approved: true },
            coverage: coverage(reviewer),
        });
        assertEquals(result.kind, "failed");
        assertEquals((await fixture.store.plans.get(fixture.planId)).state, plan.state);
        assertEquals((await fixture.store.plans.get(fixture.planId)).validationCheckpoint, plan.validationCheckpoint);
        const fresh = hostRequest(await fixture.processTurn(), "reviewer");
        assertNotEquals(fresh.identity.diffHash, reviewer.identity.diffHash);
    } finally {
        await fixture.dispose();
    }
});

test("an authorized change to approved Plan text invalidates the pending Reviewer response", async () => {
    const fixture = await hostFixture({ nonGit: true, command: "true" });
    const { store, planId } = fixture;
    try {
        const reviewer = hostRequest(await fixture.turn(), "reviewer");
        const plan = await store.plans.get(planId);
        const writer = await store.plans.lock(planId, "review override");
        const revision = await store.plans.write(
            { id: planId, body: plan.body + "\nA requirement changed.\n" },
            writer,
        );
        await store.plans.decideDeviation(
            planId,
            approvalHash(revision.body),
            "Accept the updated requirement.",
            writer,
        );
        await store.plans.unlock(writer);
        assertEquals(
            (
                await fixture.turn({
                    kind: "reviewer",
                    identity: reviewer.identity,
                    outcome: { approved: true },
                    coverage: coverage(reviewer),
                })
            ).kind,
            "failed",
        );
        const fresh = hostRequest(await fixture.turn(), "reviewer");
        assertNotEquals(fresh.identity, reviewer.identity);
        assertStringIncludes(fresh.prompt, "A requirement changed.");
    } finally {
        await fixture.dispose();
    }
});
