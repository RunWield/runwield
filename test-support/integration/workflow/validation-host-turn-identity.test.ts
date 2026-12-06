import { test } from "node:test";
import { writeFile as fsWriteFile, utimes as fsUtimes, readFile as fsReadFile } from "node:fs/promises";
import { assertEquals, assertExists, assertStringIncludes } from "../../assertions.ts";
import { notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { join, resolve } from "node:path";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { seedPlan } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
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
        const plan = await fixture.plan();
        const evidence = await fixture.evidence();
        const metrics = await fixture.metrics();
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
        assertEquals((await fixture.plan()).attrs.status, plan.attrs.status);
        assertEquals(
            (await fixture.plan()).attrs.validationCheckpoint?.reviewState,
            plan.attrs.validationCheckpoint?.reviewState,
        );
        assertEquals(await fixture.evidence(), evidence);
        assertEquals(await fixture.metrics(), metrics);
        const fresh = hostRequest(await fixture.processTurn(), "reviewer");
        assertNotEquals(fresh.identity.diffHash, reviewer.identity.diffHash);

        const displayedPlan = await fixture.plan();
        await seedPlan(
            fixture.cwd,
            "p",
            `${displayedPlan.markdown}\nA requirement changed.\n`,
            {},
            {
                expectedRevision: displayedPlan.revision,
            },
        );
        assertEquals(
            (
                await fixture.processTurn({
                    kind: "reviewer",
                    identity: fresh.identity,
                    outcome: { approved: true },
                    coverage: coverage(fresh),
                })
            ).kind,
            "failed",
        );
        assertEquals(await fixture.evidence(), evidence);
    } finally {
        await fixture.close();
    }
});

test("retained validation refreshes the review identities after authorized Plan edits", async () => {
    const fixture = await hostFixture({ retained: true });
    try {
        await withRetainedPlanFixture(fixture.root, async () => {
            const revisePlan = async (text: string) => {
                const plan = await fixture.plan();
                await seedPlan(
                    fixture.cwd,
                    "p",
                    `${plan.markdown}\n${text}\n`,
                    {},
                    { expectedRevision: plan.revision },
                );
            };
            await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
            const originalReviewer = hostRequest(await fixture.turn(), "reviewer");
            await revisePlan("The retained requirements changed during AI review.");
            const firstReport = {
                kind: "reviewer" as const,
                identity: originalReviewer.identity,
                outcome: { approved: true },
                coverage: coverage(originalReviewer),
            };
            assertEquals((await fixture.turn(firstReport)).kind, "failed");
            const currentReviewer = hostRequest(await fixture.turn(), "reviewer");
            assertNotEquals(currentReviewer.identity, originalReviewer.identity);
            const planReference =
                /^Read the complete approved Plan at (.+)\. Attached hosts can use MCP read_plan/m.exec(
                    currentReviewer.prompt,
                )?.[1];
            assertExists(planReference);
            const reviewPlan = await fsReadFile(resolve(currentReviewer.cwd, planReference), "utf8");
            assertStringIncludes(reviewPlan, "The retained requirements changed during AI review.");

            const originalDecision = hostRequest(
                await fixture.turn({
                    ...firstReport,
                    identity: currentReviewer.identity,
                    coverage: coverage(currentReviewer),
                }),
                "decision",
            );
            assertEquals(originalDecision.interaction.type, "code_review");
            await revisePlan("The retained requirements changed during Code Review.");
            const firstAnswer = {
                kind: "decision" as const,
                identity: originalDecision.identity,
                answer: { outcome: "approved" },
            };
            assertEquals((await fixture.turn(firstAnswer)).kind, "failed");
            const currentDecision = hostRequest(await fixture.turn(), "decision");
            assertNotEquals(currentDecision.identity, originalDecision.identity);
            assertStringIncludes(String(currentDecision.interaction._meta?.planContent), "changed during Code Review");
            hostRequest(await fixture.turn({ ...firstAnswer, identity: currentDecision.identity }), "recorder");
        });
    } finally {
        await fixture.close();
    }
});
