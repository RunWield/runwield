import { seedPlan } from "../../../../src/shared/testing/plan-state-fixture.ts";

import { parseAttachedMcpArgs } from "./index.ts";
import { openAttachedReviewRound, saveAttachedReviewChat } from "../../../../src/shared/attached/coordinator.ts";
import { compactResult, compactStatus } from "../../../../src/shared/attached/presentation.ts";
import { runtimeSourceArgs } from "../../../../src/testing/runtime-source-args.ts";
import { rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { captureForegroundProcess } from "@runwield/resources/process";
import { ok as assert } from "node:assert/strict";
import { assertEquals } from "../../../../src/testing/assertions.ts";
import { git } from "../../../../src/shared/git-test-fixture.ts";
import { ATTACHED_OPERATIONS, type AttachedJsonObject } from "../../../../src/shared/attached/operations.ts";
import {
    activateInput,
    EVIDENCE,
    CLI_PATH,
    DENO_CONFIG_PATH,
    pendingTriage,
    planWrittenInput,
    projectFixture,
    reachPlanning,
    readRecordBytes,
    runOperation,
    spawnAttachedCli,
    submitReview,
    triageReportInput,
} from "../../../../src/shared/attached/attached-test-fixture.ts";
import process from "node:process";

async function withProject(fn: (projectRoot: string) => Promise<void>): Promise<void> {
    const projectRoot = await projectFixture.checkout({ prefix: "runwield-attached-cli-" });
    try {
        await fn(projectRoot);
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => undefined);
    }
}

test("separate Core processes activate, accept Triage once, and replay the saved result", async () => {
    await withProject(async (projectRoot) => {
        const a = await spawnAttachedCli("activate", projectRoot, activateInput());
        assertEquals(a.code, 0, a.stderr);
        const triage = pendingTriage(a.result);

        const b = await spawnAttachedCli("triage_report", projectRoot, triageReportInput(triage));
        assertEquals(b.code, 0, b.stderr);
        assertEquals(b.result.ok && b.result.workflow.revision, 2);
        const bytesAfterB = await readRecordBytes(projectRoot, triage.workflowId);

        const c = await spawnAttachedCli("triage_report", projectRoot, triageReportInput(triage));
        assertEquals(c.result, b.result);
        assertEquals(await readRecordBytes(projectRoot, triage.workflowId), bytesAfterB);

        const d = await spawnAttachedCli("status", projectRoot, { workflowId: triage.workflowId, evidence: EVIDENCE });
        assertEquals(d.result, compactStatus(b.result, null));
        assertEquals(await readRecordBytes(projectRoot, triage.workflowId), bytesAfterB);
        assertEquals(await git(projectRoot, ["status", "--porcelain", "--ignored"]), "");
    });
});

test("two processes racing on one revision leave exactly one accepted outcome", async () => {
    await withProject(async (projectRoot) => {
        const triage = pendingTriage((await spawnAttachedCli("activate", projectRoot, activateInput())).result);
        const outcomes: AttachedJsonObject[] = [
            { routingIntent: "PLANNED_CHANGE", workKind: "FEATURE", complexity: "LOW", summary: "first" },
            { routingIntent: "INQUIRY", complexity: "LOW", summary: "second" },
        ];
        const runs = await Promise.all(
            outcomes.map((outcome, index) =>
                spawnAttachedCli(
                    "triage_report",
                    projectRoot,
                    triageReportInput({ ...triage, operationId: `op-race-${index}`, outcome }),
                ),
            ),
        );

        const accepted = runs.filter((run) => run.result.ok);
        const conflicts = runs.filter((run) => !run.result.ok && run.result.rejection.code === "revision_conflict");
        assertEquals(accepted.length, 1, JSON.stringify(runs.map((run) => run.result)));
        assertEquals(conflicts.length, 1);
        assertEquals(conflicts[0].code, 1);

        const status = await spawnAttachedCli("status", projectRoot, {
            workflowId: triage.workflowId,
            evidence: EVIDENCE,
        });
        assert(status.result.ok && accepted[0].result.ok);
        assertEquals(status.result.workflow.revision, 2);
        assertEquals(status.result, JSON.parse(JSON.stringify(compactStatus(accepted[0].result, null))));
        const full = await runOperation("status", projectRoot, { workflowId: triage.workflowId });
        assert(full.ok);
        assertEquals(JSON.parse(JSON.stringify(compactResult(full))).workflow, accepted[0].result.workflow);
    });
});

test("CLI plan_written accepts the Plan and matches the coordinator replay", async () => {
    await withProject(async (projectRoot) => {
        const { planning } = await reachPlanning(projectRoot);
        await seedPlan(projectRoot, "dark-mode-toggle", "# Toggle\n", {
            status: "draft",
            classification: "PLANNED_CHANGE",
        });
        const input = planWrittenInput(planning);
        const cli = await spawnAttachedCli("plan_written", projectRoot, input);
        assertEquals(cli.code, 0, cli.stderr);
        assertEquals(cli.result.ok && cli.result.workflow.state, "awaiting_review");
        assertEquals(
            cli.result,
            JSON.parse(JSON.stringify(compactResult(await runOperation("plan_written", projectRoot, input)))),
        );
    });
});

test("the removed submit CLI name prints a usage error", async () => {
    await withProject(async (projectRoot) => {
        const result = await captureForegroundProcess(process.execPath, {
            args: runtimeSourceArgs([
                "run",
                "-A",
                "--quiet",
                "--no-check",
                "--config",
                DENO_CONFIG_PATH,
                CLI_PATH,
                "attached",
                "submit",
            ]),
            cwd: projectRoot,
        });
        assertEquals(result.code, 1);
        const usage = new TextDecoder().decode(result.stderr);
        assert(usage.includes("Usage: wld attached"));
        for (const { name } of ATTACHED_OPERATIONS) assert(usage.includes(name), name);
    });
});

test("CLI activation still requires host evidence", async () => {
    await withProject(async (projectRoot) => {
        const { evidence: _evidence, ...input } = activateInput();
        const result = await spawnAttachedCli("activate", projectRoot, input);
        assertEquals(result.code, 1);
        assertEquals(result.result.ok, false);
        assert(!result.result.ok && result.result.rejection.field === "evidence");
    });
});

test("CLI get_pending_chat returns the oldest pending Plan review turn", async () => {
    await withProject(async (projectRoot) => {
        const workflow = await submitReview(projectRoot);
        assert(workflow.review);
        const { actionId } = workflow.review;
        const opened = await openAttachedReviewRound(projectRoot, workflow.workflowId);
        assert(opened.kind === "opened");
        for (const feedback of ["First question", "Second question"]) {
            await saveAttachedReviewChat(
                projectRoot,
                workflow.workflowId,
                actionId,
                { feedback },
                opened.basis.displayedVersion,
            );
        }
        const cli = await spawnAttachedCli("get_pending_chat", projectRoot, {
            evidence: EVIDENCE,
            workflowId: workflow.workflowId,
            actionId,
        });
        assertEquals(cli.code, 0, cli.stderr);
        assert(cli.result.ok && "chat" in cli.result);
        assertEquals(cli.result.operation, "get_pending_chat");
        assertEquals(cli.result.chat.message, "First question");
    });
});

test("Codex MCP launch metadata requires both bounded fields and rejects unknown or repeated flags", () => {
    assertEquals(parseAttachedMcpArgs([]), { host: "claude-code" });
    assertEquals(parseAttachedMcpArgs(["codex"]), { host: "codex" });
    for (const args of [
        ["codex", "--adapter-version", "0.1.0", "--adapter-contract", "1"],
        ["codex", "--adapter-contract", "1", "--adapter-version", "0.1.0"],
    ])
        assertEquals(parseAttachedMcpArgs(args), { host: "codex", adapter: { version: "0.1.0", adapterContract: 1 } });
    for (const args of [
        ["other"],
        ["codex", "--adapter-version", "0.1.0"],
        ["codex", "--adapter-contract", "1"],
        ["codex", "--adapter-version", "", "--adapter-contract", "1"],
        ["codex", "--adapter-version", "v".repeat(129), "--adapter-contract", "1"],
        ["codex", "--adapter-version", "0.1.0", "--adapter-contract", "-1"],
        ["codex", "--adapter-version", "0.1.0", "--adapter-contract", "1.5"],
        ["codex", "--adapter-version", "0.1.0", "--adapter-contract", "9007199254740992"],
        ["codex", "--adapter-version", "0.1.0", "--adapter-version", "0.2.0"],
        ["codex", "--adapter-version", "0.1.0", "--other", "1"],
    ])
        assertEquals(parseAttachedMcpArgs(args), null, JSON.stringify(args));
});
