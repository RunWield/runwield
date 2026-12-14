import { renamePlan } from "@runwield/plans/checkout-plan-rename";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Terminal, spawn as spawnPty } from "bun";
import { projects } from "@runwield/projects";
import { defineCommittedGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { RunWieldTui, initTUIWithPair, stopTUI } from "../../../tui/tui.ts";
import { VirtualTerminal } from "../../../tui/testing/virtual-terminal.ts";
import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { authorCheckoutPlan } from "@runwield/plans/project-plan-authoring";
import {
    inspectPlanFixtureController,
    planFixtureJournalDirectory,
    planFixtureJournalPath,
} from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { seedPlan, seedPlanState } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { join, relative } from "node:path";
import {
    mkdir as fsMkdir,
    readdir as fsReaddir,
    readFile as fsReadFile,
    rm as fsRm,
    rename as fsRename,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "../../../../test-support/assertions.ts";

import { archivePlan, observeBulkArchiveSelection } from "@runwield/plans/testing/checkout-archive";
import {
    listFixturePlanHistory,
    readFixtureMilestone,
    restoreFixtureMilestone,
} from "../../../../test-support/integration/plans/testing/plan-query-fixture.ts";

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

archiveTest(
    "archive CLI refuses an archived name and still resolves an exact legacy Plan ID",
    async ({ projectRoot }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        const planId = "archived/legacy-id";
        await seedPlan(projectRoot, "finished", "# Finished", { planId, status: "verified" });
        const documents = checkoutPlanDocuments.open(projectRoot);
        const before = await documents.load("finished");
        assertEquals(before?.attrs.planId, planId);
        const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
        const run = (reference: string) =>
            spawnSync(process.execPath, ["--no-env-file", "--no-install", cli, "plans", "archive", reference], {
                cwd: projectRoot,
                encoding: "utf8",
                timeout: 10_000,
            });

        const invalid = run("docs/plans/archived/old.md");
        const refusal = invalid.stdout + invalid.stderr;
        assertEquals(invalid.status, 1, refusal);
        assertStringIncludes(refusal, "Use an active Plan name");
        assertEquals((await documents.load("finished"))?.revision, before?.revision);
        assertEquals(await documents.archives(), []);

        const archived = run(planId);
        assertEquals(archived.status, 0, archived.stdout + archived.stderr);
        const [entry] = await documents.archives();
        assertEquals(entry?.name, "finished");
        assertEquals(entry?.planId, planId);
    },
);

async function runArchiveInTerminal(cwd: string, args: string[], admissionKeys: string) {
    let output = "";
    let askedToLink = false;
    const terminal = new Terminal({
        cols: 140,
        rows: 32,
        data(term, bytes) {
            output += Buffer.from(bytes).toString();
            if (
                !askedToLink &&
                output.includes("matches known Projects") &&
                output.includes("Create a separate Project")
            ) {
                askedToLink = true;
                term.write(admissionKeys);
            }
        },
    });
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const child = spawnPty([process.execPath, "--no-env-file", "--no-install", cli, "plans", "archive", ...args], {
        cwd,
        terminal,
        env: { ...process.env, BUN_FEATURE_FLAG_NO_ORPHANS: "0" },
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        const code = await Promise.race([
            child.exited,
            new Promise<never>((_resolve, reject) => {
                deadline = setTimeout(() => reject(new Error(`Archive CLI did not exit:\n${output}`)), 10_000);
            }),
        ]);
        assertEquals(code, 0, output);
        return { output, askedToLink };
    } finally {
        clearTimeout(deadline);
        child.kill("SIGKILL");
        terminal.close();
    }
}

test(
    "fresh matching clone offers admission for named archive and restore while passive commands stay passive",
    { skip: process.platform === "win32" ? "POSIX PTY acceptance" : false, timeout: 45_000 },
    () =>
        withPlanCommandFixture("runwield-archive-fresh-clone-", async ({ projectRoot }) => {
            const origin = await defineCommittedGitFixture().checkout();
            const known = join(projectRoot, "known");
            const archiveRoot = join(projectRoot, "archive-clone");
            const restoreRoot = join(projectRoot, "restore-clone");
            try {
                for (const name of [known, archiveRoot, restoreRoot]) await git(origin, ["clone", origin, name]);
                await seedPlan(known, "done", "# Done", { status: "verified" });
                const docs = checkoutPlanDocuments.open(known);
                const original = (await docs.load("done"))!;
                assertEquals(projects.checkout.inspect(archiveRoot).kind, "pending");
                const initialConfig = await fsReadFile(join(archiveRoot, ".git/config"), "utf8");

                const listing = await runArchiveInTerminal(archiveRoot, [], "\r");
                assertEquals(listing.askedToLink, false);
                assertStringIncludes(listing.output, "No archived plans found");
                const bulk = await runArchiveInTerminal(archiveRoot, ["--all", "--status", "verified"], "\r");
                assertEquals(bulk.askedToLink, false);
                assertStringIncludes(bulk.output, "No active Plans with status verified found");

                const canceled = await runArchiveInTerminal(archiveRoot, ["done"], "\r");
                assertEquals(canceled.askedToLink, true);
                assertEquals(await fsReadFile(join(archiveRoot, ".git/config"), "utf8"), initialConfig);
                assertEquals(projects.checkout.inspect(archiveRoot).kind, "pending");
                assertEquals((await docs.load("done"))?.revision, original.revision);

                const archived = await runArchiveInTerminal(archiveRoot, ["done"], "\x1b[B\x1b[B\r");
                assertEquals(archived.askedToLink, true);
                assertStringIncludes(archived.output, "Archived done to");
                assertEquals((await docs.archived("done"))?.attrs.planId, original.attrs.planId);
                assertEquals(projects.checkout.inspect(restoreRoot).kind, "pending");

                const restored = await runArchiveInTerminal(restoreRoot, ["restore", "done"], "\x1b[B\x1b[B\r");
                assertEquals(restored.askedToLink, true);
                assertStringIncludes(restored.output, "Restored done to");
                assertEquals(await docs.archived("done"), null);
                assertEquals((await docs.load("done"))?.attrs.planId, original.attrs.planId);
            } finally {
                await fsRm(origin, { recursive: true, force: true });
            }
        }),
);

archiveTest("archive keeps the listed identity when a retained Plan name is reused", async ({ projectRoot }) => {
    await withRetainedPlanFixture(projectRoot, async () => {
        const documents = checkoutPlanDocuments.open(projectRoot);
        await seedPlan(projectRoot, "shared", "# Original", { planId: "original-id", status: "verified" });
        const listed = (await documents.list()).find((plan) => plan.attrs.planId === "original-id")!;
        await fsRename(listed.path, join(projectRoot, "docs/plans/moved.md"));
        await seedPlan(projectRoot, "shared", "# Replacement", { planId: "replacement-id", status: "verified" });

        await assertRejects(
            () => checkoutPlanArchive.observeActive(projectRoot, listed.name, listed),
            Error,
            "Plan changed while selecting Plans to archive",
        );
        assertEquals((await documents.load("shared"))?.attrs.planId, "replacement-id");
        assertEquals(await documents.archives(), []);

        await captureLogs(() => runPlansArchiveCommand(["original-id"]));
        assertEquals((await documents.archived("moved"))?.attrs.planId, "original-id");
        assertEquals((await documents.load("shared"))?.attrs.planId, "replacement-id");
    });
});

archiveTest(
    "bulk archive refuses children whose parent or classification changed before observation",
    async ({ projectRoot }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            const documents = checkoutPlanDocuments.open(projectRoot);
            await seedPlan(projectRoot, "old", "# Old Epic", { classification: "PROJECT", status: "verified" });
            await seedPlan(projectRoot, "new", "# New Epic", { classification: "PROJECT", status: "draft" });
            for (const name of ["old/child", "old/reclassified", "old/unchanged"]) {
                await seedPlan(projectRoot, name, "# Child", {
                    classification: "PLANNED_CHANGE",
                    parentPlan: "old",
                    status: "draft",
                });
            }
            const listed = await documents.list();
            const child = (await documents.load("old/child"))!;
            const other = (await documents.load("old/reclassified"))!;
            await seedPlanState(
                projectRoot,
                "old/child",
                { parentPlan: "new" },
                {},
                { expectedRevision: child.revision },
            );
            await seedPlanState(
                projectRoot,
                "old/reclassified",
                { classification: "PROJECT" },
                {},
                { expectedRevision: other.revision },
            );
            const newChild = (await documents.load("old/child"))!;
            const reclassified = (await documents.load("old/reclassified"))!;
            assertEquals(newChild.attrs.parentPlan, "new");
            assertEquals(reclassified.attrs.classification, "PROJECT");

            const selection = await observeBulkArchiveSelection(projectRoot, listed, "verified");
            assertEquals(selection.planNamesToConfirm, ["old", "old/unchanged"]);
            const result = await selection.archive();
            assertEquals(
                result.archived.map(({ name }) => name),
                ["old", "old/unchanged"],
            );
            assertEquals(
                result.failed.map(({ name }) => name),
                ["old/child", "old/reclassified"],
            );
            assertEquals(await fsReadFile(newChild.path, "utf8"), newChild.markdown);
            assertEquals(await fsReadFile(reclassified.path, "utf8"), reclassified.markdown);
            assertEquals(await documents.archived("new"), null);
        });
    },
);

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

archiveTest(
    "bulk archive isolates a stranded selected Plan from healthy and empty selections",
    async ({ projectRoot }) => {
        await seedPlan(projectRoot, "blocked", "# Blocked", { status: "verified" });
        await seedPlan(projectRoot, "healthy", "# Healthy", { status: "verified" });
        await fsMkdir(planFixtureJournalDirectory(projectRoot), { recursive: true });
        const journalPath = planFixtureJournalPath(projectRoot, "stranded-bulk");
        const journal = JSON.stringify({
            version: 1,
            transitionId: "stranded-bulk",
            operation: "plan_archive",
            planName: "blocked",
            resources: [{ kind: "catalog" }, { kind: "plan", id: "blocked" }],
            state: "needs_recovery",
            beforeFacts: { plan: { revision: "0".repeat(64) } },
        });
        await fsWriteFile(journalPath, journal);

        const empty = await captureLogs(() => runPlansArchiveCommand(["--all", "--status", "user_verified"]));
        assertEquals(empty, ["[RunWield] No active Plans with status user_verified found."]);
        assertEquals(await fsReadFile(journalPath, "utf8"), journal);
        const reports = await captureLogs(() =>
            assertRejects(
                () => runPlansArchiveCommand(["--all", "--status", "verified"]),
                Error,
                "Bulk archive failed for 1 Plan(s).",
            ).then(() => undefined),
        );
        assertStringIncludes(reports.join("\n"), "Failed blocked");
        assertStringIncludes(reports.join("\n"), "Package transition needs current evidence");
        assertStringIncludes(reports.join("\n"), "Archived 1/2 matching Plan(s); 1 failed.");
        const documents = checkoutPlanDocuments.open(projectRoot);
        assertEquals((await documents.load("blocked"))?.body, "# Blocked");
        assertEquals(await documents.archived("blocked"), null);
        assertEquals((await documents.archived("healthy"))?.body, "# Healthy");
        assertEquals(await fsReadFile(journalPath, "utf8"), journal);
    },
);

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

archiveTest("bulk archive uses the exact generations selected before confirmation", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "epic", "# Epic", {
        classification: "PROJECT",
        status: "verified",
    });
    await seedPlan(projectRoot, "epic/01-child", "# Child", {
        classification: "PLANNED_CHANGE",
        parentPlan: "epic",
        status: "draft",
    });
    await seedPlan(projectRoot, "safe", "# Safe", { status: "verified" });
    const selection = await checkoutPlanArchive.prepareBulk(projectRoot, "verified");
    assertEquals(selection.planNamesToConfirm, ["epic", "epic/01-child", "safe"]);

    await seedPlanState(projectRoot, "epic", { summary: "Changed during confirmation" });
    const result = await selection.archive();
    assertEquals(
        result.archived.map(({ name }) => name),
        ["safe"],
    );
    assertEquals(
        result.failed.map(({ name }) => name),
        ["epic"],
    );
    assertStringIncludes(result.failed[0].message, "changed after this operation read it");
    const documents = checkoutPlanDocuments.open(projectRoot);
    assertEquals((await documents.load("epic"))?.attrs.summary, "Changed during confirmation");
    assertEquals((await documents.load("epic/01-child"))?.body, "# Child");
    assertEquals((await documents.archived("safe"))?.body, "# Safe");
});

archiveTest("retained bulk archive preserves body-only edits made during confirmation", async ({ projectRoot }) => {
    await withRetainedPlanFixture(projectRoot, async () => {
        await seedPlan(projectRoot, "epic", "# Epic", {
            planId: "epic-id",
            classification: "PROJECT",
            status: "verified",
        });
        await seedPlan(projectRoot, "epic/01-child", "# Child", {
            planId: "child-id",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            status: "draft",
        });
        await seedPlan(projectRoot, "safe", "# Safe", { status: "verified" });
        const selection = await checkoutPlanArchive.prepareBulk(projectRoot, "verified");
        assertEquals(selection.planNamesToConfirm, ["epic", "epic/01-child", "safe"]);
        const parentPath = join(projectRoot, "docs/plans/epic.md");
        const childPath = join(projectRoot, "docs/plans/epic/01-child.md");
        const child = await fsReadFile(childPath, "utf8");
        const parent = (await fsReadFile(parentPath, "utf8")) + "\nRequirements revised during confirmation.\n";
        const controllerIdentity = { planName: "epic", planId: "epic-id" };
        const controller = await inspectPlanFixtureController(projectRoot, controllerIdentity);
        await fsWriteFile(parentPath, parent);

        const result = await selection.archive();
        assertEquals(
            result.archived.map(({ name }) => name),
            ["safe"],
        );
        assertEquals(
            result.failed.map(({ name }) => name),
            ["epic"],
        );
        assertStringIncludes(result.failed[0].message, "changed on disk after this operation loaded it");
        assertEquals(await fsReadFile(parentPath, "utf8"), parent);
        assertEquals(await fsReadFile(childPath, "utf8"), child);
        assertEquals(await inspectPlanFixtureController(projectRoot, controllerIdentity), controller);
        assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("epic"), null);
        assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("epic/01-child"), null);
    });
});

archiveTest("single archive refuses a replacement made at the anonymous Plan confirmation", async ({ homeDir }) => {
    process.chdir(homeDir);
    await withRetainedPlanFixture(homeDir, async () => {
        const folder = join(homeDir, "docs/plans");
        const path = join(folder, "anonymous.md");
        const frontMatter = "---\nstatus: verified\nclassification: PLANNED_CHANGE\n---\n";
        const original = frontMatter + "# Original Plan\n";
        const replacement = frontMatter + "# Replacement Plan\n";
        await fsMkdir(folder, { recursive: true });
        await fsWriteFile(path, original);
        const terminal = new VirtualTerminal({ columns: 120, rows: 30 });
        const tui = new RunWieldTui(terminal);
        initTUIWithPair({ terminal, tui });
        try {
            const outcome = assertRejects(
                () => runPlansArchiveCommand(["anonymous"]),
                Error,
                "changed on disk after this operation loaded it",
            );
            const deadline = Date.now() + 5_000;
            while (!terminal.getScreenText().includes("Continue") && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 10));
                await terminal.flush();
            }
            assertStringIncludes(terminal.getScreenText(), "Continue");
            await fsWriteFile(path, replacement);
            terminal.input("\x1b[B");
            terminal.input("\r");
            await outcome;
            assertEquals(await fsReadFile(path, "utf8"), replacement);
            assertEquals(await checkoutPlanDocuments.open(homeDir).archived("anonymous"), null);
            assertEquals(await inspectPlanFixtureController(homeDir, { planName: "anonymous" }), null);

            await captureLogs(() => runPlansArchiveCommand(["anonymous"]));
            const archived = await checkoutPlanDocuments.open(homeDir).archived("anonymous");
            assertEquals(archived?.body, "# Replacement Plan\n");
            assertEquals(typeof archived?.attrs.planId, "string");
        } finally {
            stopTUI();
        }
    });
});

archiveTest("package-backed archive and restore report the committed front matter", async ({ projectRoot }) => {
    await seedPlan(projectRoot, "done", "# Done", { status: "verified" });
    const documents = checkoutPlanDocuments.open(projectRoot);
    const original = (await documents.load("done"))!;
    const archived = await checkoutPlanArchive.archiveObserved(
        projectRoot,
        { planName: "done", planId: original.attrs.planId, revision: original.revision },
        { reason: "Complete", now: "2026-11-24T18:00:00.000Z" },
    );
    const storedArchive = (await documents.archived("done"))!;
    assertEquals(archived.attrs, storedArchive.attrs);
    assertEquals(archived.attrs.archiveReason, "Complete");
    assertEquals(archived.attrs.archivedAt, "2026-11-24T18:00:00.000Z");
    assertEquals(archived.attrs.archivedFromStatus, "verified");

    const restored = await checkoutPlanArchive.restoreObserved(projectRoot, {
        planName: "done",
        planId: storedArchive.attrs.planId,
        revision: storedArchive.revision,
    });
    const active = (await documents.load("done"))!;
    assertEquals(restored.attrs, active.attrs);
    assertEquals(restored.attrs.planId, original.attrs.planId);
    assertEquals(restored.attrs.archivedAt, undefined);
    assertEquals(typeof restored.attrs.restoredAt, "string");

    const rearchived = await checkoutPlanArchive.archiveObserved(
        projectRoot,
        { planName: "done", planId: active.attrs.planId, revision: active.revision },
        { reason: "Complete again" },
    );
    assertEquals(rearchived.attrs, (await documents.archived("done"))?.attrs);
    assertEquals(rearchived.attrs.archiveReason, "Complete again");
    assertEquals(rearchived.attrs.restoredAt, undefined);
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
        const { recordPlanEvent } =
            await import("../../../../test-support/integration/plans/testing/plan-state-fixture.ts");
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
