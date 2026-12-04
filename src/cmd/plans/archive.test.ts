import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import { planFixtureJournalDirectory, planFixtureJournalPath } from "../../shared/testing/plan-state-fixture.ts";
import { seedPlan } from "../../shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../shared/testing/retained-plan-fixture.ts";
import { relative } from "node:path";
import { mkdir as fsMkdir, readdir as fsReaddir, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "../../testing/assertions.ts";

import {
    archivePlan,
    listFixturePlanHistory,
    readFixtureMilestone,
    restoreFixtureMilestone,
} from "../../shared/testing/plan-query-fixture.ts";

import { runPlansArchiveCommand } from "./archive.ts";
import { type PlanCommandFixture, withPlanCommandFixture } from "./plans-command-test-fixture.ts";

async function captureLogs(run: () => Promise<void>): Promise<string[]> {
    const logs: string[] = [];
    const original = console.log;
    console.log = (message = "") => logs.push(String(message));
    try {
        await run();
    } finally {
        console.log = original;
    }
    return logs;
}

function archiveTest(name: string, run: (fixture: PlanCommandFixture) => Promise<void>): void {
    test(name, () => withPlanCommandFixture("runwield-plans-archive-command-", run));
}

archiveTest("archive command lists archived fixture Plans", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "done", "# Done\n\nFinished work.", {
        status: "verified",
        summary: "Done plan",
        planId: "done-id",
    });
    await archivePlan(projectRoot, "done", { reason: "complete" });

    const logs = await captureLogs(() => runPlansArchiveCommand([]));

    assertEquals(
        logs.some((line) => line.includes("Archived plans")),
        true,
    );
    assertEquals(
        logs.some((line) => line.includes("done-id")),
        true,
    );
    assertEquals(
        logs.some((line) => line.includes("Reason: complete")),
        true,
    );
});

archiveTest("archive command resolves a planId and runs the real archive transaction", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "canonical-plan", "# Draft\n\nKeep this body.", {
        status: "draft",
        summary: "Draft plan",
        planId: "plan-id-1",
    });

    const logs = await captureLogs(() => runPlansArchiveCommand(["plan-id-1", "--reason", "stale", "--force"]));

    assertEquals(await checkoutPlanDocuments.open(projectRoot).load("canonical-plan"), null);
    const archived = await checkoutPlanDocuments.open(projectRoot).archived("canonical-plan");
    assertEquals(archived?.body, "# Draft\n\nKeep this body.");
    assertEquals(archived?.attrs.archiveReason, "stale");
    assertEquals(archived?.attrs.archivedFromStatus, "draft");
    assertEquals(
        logs.some((line) => line.includes(relative(projectRoot, archived!.path))),
        true,
    );
    assertEquals(
        await fsReaddir(planFixtureJournalDirectory(projectRoot), { withFileTypes: true }).catch(() => []),
        [],
    );
});

archiveTest("archive command cannot bypass a stranded lifecycle transaction", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "blocked", "# Blocked", {
        status: "draft",
        planId: "blocked-id",
    });
    await fsMkdir(planFixtureJournalDirectory(projectRoot), { recursive: true });
    await fsWriteFile(
        planFixtureJournalPath(projectRoot, "stranded-archive"),
        JSON.stringify({
            version: 1,
            transitionId: "stranded-archive",
            operation: "plan_archive",
            planName: "blocked",
            state: "needs_recovery",
            beforeFacts: { plan: { revision: "0".repeat(64) } },
        }),
    );

    await assertRejects(
        () => runPlansArchiveCommand(["blocked-id", "--force"]),
        Error,
        "Package transition needs current evidence",
    );
    assertEquals((await checkoutPlanDocuments.open(projectRoot).load("blocked"))?.body, "# Blocked");
    assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("blocked"), null);
});

archiveTest("archive command restores archived Plans through the real transaction", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "done", "# Done\n\nPreserved.", {
        status: "verified",
        planId: "done-id",
    });
    await archivePlan(projectRoot, "done", { reason: "done" });
    const archived = await checkoutPlanDocuments.open(projectRoot).archived("done");

    for (const rename of [["--to", "done-restored"], ["--to=done-restored"], ["--to"]]) {
        await assertRejects(
            () => runPlansArchiveCommand(["restore", "done-id", ...rename]),
            Error,
            "Archive restore keeps the saved Plan name and ID",
        );
        assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("done"), archived);
        assertEquals(await checkoutPlanDocuments.open(projectRoot).list(), []);
    }

    const logs = await captureLogs(() => runPlansArchiveCommand(["restore", "done-id"]));

    assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("done"), null);
    const restored = await checkoutPlanDocuments.open(projectRoot).load("done");
    assertEquals(restored?.body, "# Done\n\nPreserved.");
    assertEquals(restored?.attrs.planId, "done-id");
    assertEquals(restored?.attrs.restoredFromPath, archived?.path);
    assertEquals(
        logs.some((line) => line.includes(`Restored done-id to ${relative(projectRoot, restored!.path)}`)),
        true,
    );
});

archiveTest("bulk archive moves matching parents, their children, and standalone Plans", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "epic", "# Epic", {
        classification: "PROJECT",
        status: "verified",
        summary: "Done epic",
    });
    await seedPlan(projectRoot, "epic/01-child", "# Child", {
        classification: "PLANNED_CHANGE",
        parentPlan: "epic",
        status: "draft",
        summary: "Child",
    });
    await seedPlan(projectRoot, "standalone", "# Standalone", {
        status: "verified",
        summary: "Done",
    });
    await seedPlan(projectRoot, "keep", "# Keep", { status: "draft" });

    const logs = await captureLogs(() =>
        runPlansArchiveCommand(["--all", "--status", "verified", "--reason", "batch done"]),
    );

    assertEquals(
        (await checkoutPlanDocuments.open(projectRoot).archives()).map((plan) => plan.name),
        ["epic", "epic/01-child", "standalone"],
    );
    assertEquals(
        (await checkoutPlanDocuments.open(projectRoot).list()).map((plan) => plan.name),
        ["keep"],
    );
    assertEquals(
        (await checkoutPlanDocuments.open(projectRoot).archived("epic/01-child"))?.attrs.archiveReason,
        "batch done",
    );
    assertEquals(
        logs.some((line) => line.includes("Archived 3/3 matching Plan(s); 0 failed")),
        true,
    );
});

archiveTest("archive command reports an empty bulk match without writing Plans", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "keep", "# Keep", { status: "draft" });

    const logs = await captureLogs(() => runPlansArchiveCommand(["--all", "--status", "verified"]));

    assertEquals(logs, ["[RunWield] No active Plans with status verified found."]);
    assertEquals(
        (await checkoutPlanDocuments.open(projectRoot).list()).map((plan) => plan.name),
        ["keep"],
    );
    assertEquals(await checkoutPlanDocuments.open(projectRoot).archives(), []);
});

archiveTest("archive command validates its argument combinations before filesystem work", async () => {
    await assertRejects(() => runPlansArchiveCommand(["restore"]), Error, "Missing archived Plan name");
    await assertRejects(() => runPlansArchiveCommand(["--all"]), Error, "Missing --status");
    await assertRejects(() => runPlansArchiveCommand(["--status", "verified"]), Error, "--status requires --all");
    await assertRejects(
        () => runPlansArchiveCommand(["some-plan", "--all", "--status", "verified"]),
        Error,
        "Unexpected archive argument with --all",
    );
    await assertRejects(() => runPlansArchiveCommand(["restore", "done", "--all"]), Error, "Cannot use --all");

    const logs = await captureLogs(() => runPlansArchiveCommand(["--help"]));
    assertStringIncludes(logs.join("\n"), "plans archive restore");
    assertEquals(logs.join("\n").includes("--to"), false);
});

archiveTest(
    "archive listing retains pending workflow notices for readable local documents",
    async ({ projectRoot }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            const { join } = await import("node:path");
            await fsMkdir(join(projectRoot, "docs/plans/archived"), { recursive: true });
            await fsWriteFile(join(projectRoot, "docs/plans/archived/local.md"), "# Local archived notes\n");
            const logs = await captureLogs(() => runPlansArchiveCommand([]));
            assertStringIncludes(logs.join("\n"), "local");
            assertStringIncludes(logs.join("\n"), "Workflow details pending");
        });
    },
);

archiveTest(
    "renamed Epics retain readable archived versions and keep their new name after content restore",
    async ({ projectRoot }) => {
        const { renamePlan } = await import("../../plan-store/index.ts");
        const { recordPlanEvent } = await import("../../shared/testing/plan-state-fixture.ts");
        await authorCheckoutPlan(projectRoot, {
            planName: "original",
            contextMarkdown: "# Epic\n",
            definition: { classification: "PROJECT", type: "epic" },
        });
        await recordPlanEvent({
            cwd: projectRoot,
            planName: "original",
            event: "review_approved",
            currentStatus: "draft",
        });
        const approved = await listFixturePlanHistory(projectRoot, "original");
        await renamePlan(projectRoot, approved.planId, "renamed", approved.revision);
        await captureLogs(() => runPlansArchiveCommand(["renamed", "--force", "--reason", "Shelved"]));
        const archived = await listFixturePlanHistory(projectRoot, approved.planId);
        assertEquals(
            archived.milestones.map((entry) => entry.milestone),
            ["approved", "archived"],
        );
        assertEquals(archived.milestones[1].reason, "Shelved");
        const version = approved.milestones[0].version;
        assertEquals((await readFixtureMilestone(projectRoot, approved.planId, version))["context.md"], "# Epic\n");
        await assertRejects(
            () => restoreFixtureMilestone(projectRoot, approved.planId, version, archived.revision),
            Error,
            "archived Plan",
        );
        await captureLogs(() => runPlansArchiveCommand(["restore", approved.planId]));
        const live = await listFixturePlanHistory(projectRoot, approved.planId);
        await restoreFixtureMilestone(projectRoot, approved.planId, version, live.revision);
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("renamed"))?.attrs.planId, approved.planId);
    },
);
