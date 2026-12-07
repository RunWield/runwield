import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { dirname, join } from "node:path";
import { recordPlanEvent, seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import { type PlanFrontMatterInput } from "@runwield/plans/format";

import { presentEpicChildPlan } from "@runwield/session-runtime/host/epic-continuation";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";

import type { HostedSession } from "@runwield/session-runtime/host";
import type { RuntimeSystemStatusEvent } from "@runwield/session-runtime/events";

type CapturedStatusEvent = Pick<RuntimeSystemStatusEvent, "type" | "message" | "header" | "level">;
type CapturedStatusSession = Pick<HostedSession, "cwd" | "getEventSink">;

async function writePlan(cwd: string, name: string, attrs: PlanFrontMatterInput) {
    const path = join(cwd, "docs", "plans", `${name}.md`);
    await fsMkdir(dirname(path), { recursive: true });
    const lines = ["---"];
    for (const [key, value] of Object.entries(attrs)) {
        if (Array.isArray(value)) {
            lines.push(`${key}:`);
            for (const item of value) lines.push(`  - ${JSON.stringify(item)}`);
        } else {
            lines.push(`${key}: ${JSON.stringify(value)}`);
        }
    }
    lines.push("---", "", `# ${name}`, "");
    await fsWriteFile(path, lines.join("\n"));
}

async function makeProject() {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    return await withRetainedPlanFixture(cwd, async () => {
        await fsMkdir(join(cwd, "docs", "plans", "epic"), { recursive: true });
        await writePlan(cwd, "epic", {
            classification: "PROJECT",
            complexity: "HIGH",
            status: "ready_for_work",
            summary: "Parent epic",
            affectedPaths: [],
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        return cwd;
    });
}

test("resolveEpicContinuation selects the earliest non-terminal child by order", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic/01-done", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "validated",
            summary: "Done",
            affectedPaths: [],
            parentPlan: "epic",
            order: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/03-ready", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "ready_for_work",
            summary: "Ready",
            affectedPaths: [],
            parentPlan: "epic",
            order: 3,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/02-draft", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "draft",
            summary: "Draft",
            affectedPaths: [],
            parentPlan: "epic",
            dependencies: ["01-done"],
            order: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
        });

        const result = await resolveEpicContinuation({ cwd, completedPlanName: "epic/01-done" });
        assertEquals(result.kind, "plan");
        assertEquals(result.childPlanName, "epic/02-draft");
    });
});

test("resolveEpicContinuation trusts the delivered child document over a stale controller status", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic/01-done", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "ready_for_work",
            summary: "Done",
            affectedPaths: [],
            parentPlan: "epic",
            order: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/02-next", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "draft",
            summary: "Next",
            affectedPaths: [],
            parentPlan: "epic",
            dependencies: ["01-done"],
            order: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        const completed = await checkoutPlanDocuments.open(cwd).load("epic/01-done");
        if (!completed) throw new Error("Expected completed child Plan.");
        await seedPlanState(
            cwd,
            "epic/01-done",
            { status: "ready_for_work" },
            {},
            { expectedRevision: completed.revision },
        );
        const path = join(cwd, "docs", "plans", "epic", "01-done.md");
        await fsWriteFile(
            path,
            (await fsReadFile(path, "utf8")).replace('status: "ready_for_work"', 'status: "validated"'),
        );

        const result = await resolveEpicContinuation({ cwd, completedPlanName: "epic/01-done" });

        assertEquals(result.kind, "plan");
        assertEquals(result.childPlanName, "epic/02-next");
    });
});

test("a completed sequence reports no remaining children after its final child", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic", {
            classification: "PROJECT",
            type: "sequence",
            complexity: "HIGH",
            status: "ready_for_work",
            summary: "Completed sequence",
            affectedPaths: [],
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/01-done", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "reviewed",
            parentPlan: "epic",
            order: 1,
            affectedPaths: [],
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await recordPlanEvent({
            cwd,
            planName: "epic/01-done",
            event: "validation_passed",
            currentStatus: "reviewed",
            details: {
                executionMode: "worktree",
                deliveryEvidence: {
                    version: 1,
                    mode: "worktree_merge",
                    executionCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    targetBranch: "main",
                    targetHeadBeforeMerge: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                },
            },
        });
        assertEquals((await checkoutPlanDocuments.open(cwd).load("epic"))?.attrs.status, "verified");
        const result = await resolveEpicContinuation({ cwd, completedPlanName: "epic/01-done" });
        assertEquals(result.kind, "none");
        assertEquals(result.reason, "parent_epic_not_active");
    });
});

test("resolveEpicContinuation stops on the first blocked child instead of skipping later work", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic/01-done", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "verified",
            summary: "Done",
            affectedPaths: [],
            parentPlan: "epic",
            order: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/02-hold", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "on_hold",
            summary: "Hold",
            affectedPaths: [],
            parentPlan: "epic",
            order: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/03-ready", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "ready_for_work",
            summary: "Ready",
            affectedPaths: [],
            parentPlan: "epic",
            order: 3,
            createdAt: "2026-01-01T00:00:00.000Z",
        });

        const result = await resolveEpicContinuation({ cwd, completedPlanName: "epic/01-done" });
        assertEquals(result.kind, "blocked");
        assertEquals(result.reason, "child_on_hold");
        assertEquals(result.childPlanName, "epic/02-hold");
    });
});

test("resolveEpicContinuation requires dependencies to be verified", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic/01-done", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "verified",
            summary: "Done",
            affectedPaths: [],
            parentPlan: "epic",
            order: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
        });
        await writePlan(cwd, "epic/02-next", {
            classification: "PLANNED_CHANGE",
            complexity: "MEDIUM",
            status: "ready_for_work",
            summary: "Next",
            affectedPaths: [],
            parentPlan: "epic",
            dependencies: ["missing-child"],
            order: 2,
            createdAt: "2026-01-01T00:00:00.000Z",
        });

        const result = await resolveEpicContinuation({ cwd, completedPlanName: "epic/01-done" });
        assertEquals(result.kind, "blocked");
        assertEquals(result.reason, "dependency_missing");
    });
});

function makeFakeHostedSession(cwd: string, events: CapturedStatusEvent[]): CapturedStatusSession {
    return {
        cwd,
        getEventSink: () => (event: CapturedStatusEvent) => events.push(event),
    };
}

test("presentEpicChildPlan shows the loading notice and the same details as the manual load flow", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        const path = join(cwd, "docs", "plans", "epic", "02-next.md");
        await fsWriteFile(
            path,
            [
                "---",
                `classification: "PLANNED_CHANGE"`,
                `complexity: "MEDIUM"`,
                `status: "ready_for_work"`,
                `parentPlan: "epic"`,
                `order: 2`,
                `createdAt: "2026-01-01T00:00:00.000Z"`,
                "---",
                "",
                "# epic/02-next",
                "",
                "## Context",
                "",
                "Child context text.",
                "",
                "## Objective",
                "",
                "Child objective text.",
                "",
            ].join("\n"),
        );

        const events: CapturedStatusEvent[] = [];
        const session = makeFakeHostedSession(cwd, events);
        const plan = await presentEpicChildPlan(session as HostedSession, "epic/02-next");

        assertEquals(Boolean(plan), true);
        const statuses = events.filter((event) => event.type === "system_status");
        assertEquals(statuses.length, 2);
        assertEquals(statuses[0].header, "RunWield");
        assertStringIncludes(statuses[0].message, "Loading Plan: epic/02-next");
        assertEquals(statuses[1].header, "Plan");
        assertStringIncludes(statuses[1].message, "Classification: PLANNED_CHANGE");
        assertStringIncludes(statuses[1].message, "Summary:        Child context text.");
        assertStringIncludes(statuses[1].message, "Child objective text.");
    });
});

test("presentEpicChildPlan warns and returns null when the child Plan is missing", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        const events: CapturedStatusEvent[] = [];
        const session = makeFakeHostedSession(cwd, events);
        const plan = await presentEpicChildPlan(session as HostedSession, "epic/99-missing");

        assertEquals(plan, null);
        const statuses = events.filter((event) => event.type === "system_status");
        assertEquals(statuses.length, 2);
        assertStringIncludes(statuses[0].message, "Loading Plan: epic/99-missing");
        assertEquals(statuses[1].level, "warning");
        assertStringIncludes(statuses[1].message, "child Plan not found");
    });
});

for (const orders of [
    [undefined, 2],
    [1, 1],
]) {
    test(`automatic continuation blocks ambiguous child order ${JSON.stringify(orders)}`, async () => {
        const cwd = await makeProject();
        return await withRetainedPlanFixture(cwd, async () => {
            await writePlan(cwd, "epic/00-done", {
                classification: "PLANNED_CHANGE",
                status: "verified",
                parentPlan: "epic",
                order: 0,
            });
            for (const [index, order] of orders.entries()) {
                await writePlan(cwd, `epic/0${index + 1}-next`, {
                    classification: "PLANNED_CHANGE",
                    status: "draft",
                    parentPlan: "epic",
                    ...(order === undefined ? {} : { order }),
                });
            }
            const resolution = await resolveEpicContinuation({ cwd, completedPlanName: "epic/00-done" });
            assertEquals(resolution.kind, "blocked");
            assertStringIncludes(resolution.reason || "", "order");
        });
    });
}

test("a completed family needs no next-child order to finish continuation", async () => {
    const cwd = await makeProject();
    return await withRetainedPlanFixture(cwd, async () => {
        await writePlan(cwd, "epic/done", { classification: "PLANNED_CHANGE", status: "verified", parentPlan: "epic" });
        const resolution = await resolveEpicContinuation({ cwd, completedPlanName: "epic/done" });
        assertEquals(resolution.kind, "none");
        assertEquals(resolution.reason, "no_remaining_children");
    });
});
