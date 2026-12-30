import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { activate, openAttachedReviewRound, runAttachedOperation, saveAttachedReviewChat } from "@runwield/connect";
import { bunRunArgs } from "../../../../../test-support/runtime-source-args.ts";
import { test } from "node:test";
import { mkdir as fsMkdir, writeFile as fsWriteFile, readFile as fsReadFile, rm as fsRm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../../test-support/assertions.ts";
import { join } from "node:path";
import { getHomeDir } from "@runwield/resources/home";
import { Client } from "@modelcontextprotocol/sdk/client";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
import { attachedValidationFixture } from "../validation-test-fixture.ts";
import { inspectSemantic } from "../delivery-test-fixture.ts";
import { getWorktreeReviewDiff } from "@runwield/projects";
import { parseDiffFiles, readReviewDiff } from "@runwield/workflow/review";
import {
    loadAttachedWorkflowRecord,
    locateAttachedWorkflows,
    writeAttachedWorkflowRecord,
} from "@runwield/workflow/attached-record-store";
import { CLI_PATH, EVIDENCE, projectFixture, spawnAttachedCli, submitReview } from "../attached-test-fixture.ts";
import { type AttachedJsonObject, type AttachedOperationResult } from "@runwield/workflow/attached-operations";

import process from "node:process";
import { git } from "../../../../../test-support/git-test-fixture.ts";

async function installCheckpointHook(root: string) {
    const hooks = join(root, ".git", "hooks");
    await git(root, ["config", "core.hooksPath", hooks]);
    await fsWriteFile(
        join(hooks, "pre-commit"),
        `#!/bin/sh
        grep -q 'value = 2' implementation.ts && exit 0
        echo 'checkpoint stdout'
        echo 'checkpoint stderr' >&2
        exit 1
`,
        { mode: 0o755 },
    );
}

for (const host of [
    { id: "claude-code", name: EVIDENCE.host, version: EVIDENCE.hostVersion },
    { id: "codex", name: "codex-mcp-client", version: "0.164.0-alpha.11.1" },
]) {
    for (const mode of [
        "repairs and reaches the limit",
        "resumes on task_completed",
        "pauses after a history move",
        "stopped",
        "first",
    ]) {
        const moved = mode === "pauses after a history move";
        const resumes = mode === "resumes on task_completed";
        const title =
            mode === "stopped"
                ? "CORE-PUB-21: start_execution after Stop asks for the setup command"
                : mode === "first"
                  ? "CORE-PUB-21: first Connect start with commit hooks and no command asks for one"
                  : `CORE-PUB-27: execution setup ${mode}`;
        test(`${title} in ${host.name}`, async () => {
            const root = await projectFixture.checkout();
            const worker = new Client(host);
            const transport = new StdioClientTransport({
                command: process.execPath,
                args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host.id === "codex" ? ["codex"] : [])),
                cwd: root,
                env: Object.fromEntries(
                    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
                ),
                stderr: "pipe",
            });
            try {
                const { plans } = openPlanStore(await projects.open(root));
                const plan = await plans.write({ name: "startup setup", body: "# Plan\n\nUpdate README.md." });
                await plans.approve(plan.id, approvalHash(plan.body));
                const activated = await activate({
                    projectRoot: root,
                    operationId: "activate-setup",
                    evidence: { ...EVIDENCE, host: host.name, hostVersion: host.version },
                    payload: { requestText: "Update README", hostRequestId: "setup" },
                });
                assert(activated.ok);
                const workflowId = activated.workflow.workflowId;
                const location = locateAttachedWorkflows(root);
                const loaded = await loadAttachedWorkflowRecord(location, workflowId);
                assert(loaded.status === "found");
                const seeded = {
                    ...loaded.record,
                    revision: loaded.record.revision + 1,
                    state: "plan_ready" as const,
                    plan: { planId: plan.id, planName: plan.name },
                };
                assert(
                    (await writeAttachedWorkflowRecord(location, seeded, loaded.record.revision)).status === "written",
                );
                const repairFile = resumes && host.id === "claude-code";
                const failure = "echo startup-out; echo startup-err >&2; exit 7";
                const setupCommand = moved
                    ? "git switch --detach HEAD && printf keep > history-proof.txt"
                    : repairFile
                      ? `grep -qx '# Setup repair file' README.md || { ${failure}; }`
                      : failure;
                if (mode === "first") await installCheckpointHook(root);
                else setExactProjectCustomSetting("worktree_setup_command", setupCommand, root);
                await worker.connect(transport);
                const call = async (name: string, args: AttachedJsonObject = {}) => {
                    const reply = await worker.callTool({ name, arguments: { workflowId, ...args } });
                    const result: AttachedOperationResult = JSON.parse(JSON.stringify(reply.structuredContent));
                    assert(result.ok, JSON.stringify(result));
                    return result;
                };
                let current = (
                    await call("start_execution", {
                        expectedRevision: seeded.revision,
                        operationId: "start",
                        payload: {},
                    })
                ).workflow;
                const answerSetupCommand = async (defaultValue: string, answer: string) => {
                    const action = current.nextAction;
                    assert(action.kind === "validation");
                    const instructions = await worker.callTool({
                        name: "get_instructions",
                        arguments: { workflowId, actionId: action.actionId },
                    });
                    const text = JSON.stringify(instructions.structuredContent);
                    assertStringIncludes(text, '"key":"setup_command"');
                    assertStringIncludes(text, `"defaultValue":${JSON.stringify(defaultValue)}`);
                    const reply = await call("validation_decision", {
                        expectedRevision: current.revision,
                        operationId: "answer-setup-command",
                        payload: { actionId: action.actionId, answer: { outcome: "text", value: answer } },
                    });
                    current = reply.workflow;
                    assertEquals(current.nextAction.kind, "implementation");
                    assertEquals((await plans.get(plan.id)).state.status, "in_progress");
                };
                if (mode === "first") {
                    await answerSetupCommand("", "");
                    return;
                }
                if (moved) {
                    const decision = current.nextAction;
                    assert(decision.kind === "validation");
                    const instructions = await worker.callTool({
                        name: "get_instructions",
                        arguments: { workflowId, actionId: decision.actionId },
                    });
                    assertStringIncludes(JSON.stringify(instructions.structuredContent), '"key":"setup_moved_history"');
                    const saved = await loadAttachedWorkflowRecord(location, workflowId);
                    assert(saved.status === "found" && saved.record.setupRepair);
                    assertEquals(
                        await fsReadFile(join(saved.record.setupRepair.cwd, "history-proof.txt"), "utf8"),
                        "keep",
                    );
                    const stopped = await call("validation_decision", {
                        expectedRevision: current.revision,
                        operationId: "stop-after-move",
                        payload: { actionId: decision.actionId, answer: { outcome: "selected", value: "stop" } },
                    });
                    assertEquals(stopped.workflow.state, "plan_ready");
                    assertEquals((await plans.get(plan.id)).state.status, "ready_for_work");
                    assertEquals((await plans.get(plan.id)).state.executionId, undefined);
                    return;
                }
                const repair = current.nextAction;
                assert(repair.kind === "validation" && repair.request.kind === "repair");
                const instructions = await worker.callTool({
                    name: "get_instructions",
                    arguments: { workflowId, actionId: repair.actionId },
                });
                const fetched: { ok: boolean; instructions: { text: string } } = JSON.parse(
                    JSON.stringify(instructions.structuredContent),
                );
                assert(fetched.ok);
                assertStringIncludes(fetched.instructions.text, `Setup command:\n${setupCommand}`);
                assertStringIncludes(fetched.instructions.text, "\nSetup output:\nstartup-out\n\nstartup-err\n");
                const pending = (await plans.get(plan.id)).state;
                assertEquals(pending.status, "ready_for_work");
                assertEquals(pending.executionId, undefined);
                await plans.unlock(await plans.lock(plan.id, "check setup lock"));
                for (const inspectOnly of [true, false]) {
                    const { workflow } = await call("status", { inspectOnly });
                    assert(workflow.nextAction.kind === "validation");
                    assertEquals(workflow.nextAction.actionId, repair.actionId);
                }
                await fsWriteFile(join(repair.request.cwd, "README.md"), "# Setup repair file\n");
                const submit = async (name: string, payload: AttachedJsonObject = {}) => {
                    const action = current.nextAction;
                    assert(action.kind === "validation");
                    current = (
                        await call(name, {
                            expectedRevision: current.revision,
                            operationId: crypto.randomUUID(),
                            payload: { actionId: action.actionId, ...payload },
                        })
                    ).workflow;
                };
                const diff = await call("review_diff", {
                    expectedRevision: current.revision,
                    operationId: "startup-diff",
                    payload: { actionId: repair.actionId, command: "show", path: "README.md" },
                });
                assertStringIncludes(diff.diff?.text ?? "", "Setup repair file");
                current = diff.workflow;
                if (resumes) {
                    if (!repairFile)
                        setExactProjectCustomSetting(
                            "worktree_setup_command",
                            "grep -qx '# Setup repair file' README.md",
                            repair.request.cwd,
                        );
                    await submit("task_completed", { message: "Fixed setup in the checkout." });
                    assertEquals(current.state, "implementing");
                    assert(current.nextAction.kind === "implementation");
                    const started = (await plans.get(plan.id)).state;
                    assertEquals(started.status, "in_progress");
                    assert(started.executionId);
                    return;
                }
                for (let round = 0; round < 2; round++)
                    await submit("task_completed", { message: "Retry the setup command." });
                const limit = current.nextAction;
                assert(limit.kind === "validation");
                const decision = await worker.callTool({
                    name: "get_instructions",
                    arguments: { workflowId, actionId: limit.actionId },
                });
                assertStringIncludes(JSON.stringify(decision.structuredContent), '"key":"setup_limit"');
                if (mode === "stopped") {
                    await submit("validation_decision", { answer: { outcome: "selected", value: "stop" } });
                    assertEquals(current.state, "plan_ready");
                    const fixed = "grep -qx '# Setup repair file' README.md";
                    setExactProjectCustomSetting("worktree_setup_command", fixed, root);
                    current = (
                        await call("start_execution", {
                            expectedRevision: current.revision,
                            operationId: "restart-after-stop",
                            payload: {},
                        })
                    ).workflow;
                    await answerSetupCommand(setupCommand, fixed);
                    assertEquals(
                        await fsReadFile(join(repair.request.cwd, "README.md"), "utf8"),
                        "# Setup repair file\n",
                    );
                    return;
                }
                await submit("validation_decision", { answer: { outcome: "selected", value: "continue" } });
                await submit("task_completed", { message: "The command still needs correction." });
                if (host.id === "codex") {
                    await submit("validation_decision", { answer: { outcome: "selected", value: "stop" } });
                    assertEquals(current.state, "plan_ready");
                    assertEquals((await plans.get(plan.id)).state.executionId, undefined);
                    assertEquals(
                        await fsReadFile(join(repair.request.cwd, "README.md"), "utf8"),
                        "# Setup repair file\n",
                    );
                    return;
                }
                await submit("validation_decision", { answer: { outcome: "selected", value: "edit_command" } });
                const edit = current.nextAction;
                assert(edit.kind === "validation");
                const command = await worker.callTool({
                    name: "get_instructions",
                    arguments: { workflowId, actionId: edit.actionId },
                });
                assertStringIncludes(JSON.stringify(command.structuredContent), '"key":"setup_command"');
                const recordPath = join(location.workflowsDir, `${workflowId}.json`);
                const snapshot = join(root, ".git", "setup-writer-checkpoint.json");
                const answer = { outcome: "text", value: `cp '${recordPath}' '${snapshot}'` };
                await submit("validation_decision", { answer });
                assertEquals(current.state, "implementing");
                const executionId = (await plans.get(plan.id)).state.executionId;
                assert(executionId);
                const checkpoint: typeof loaded.record = JSON.parse(await fsReadFile(snapshot, "utf8"));
                assert(checkpoint.setupRepair && checkpoint.executionWriter && !checkpoint.execution);
                const revision = current.revision + 1;
                assert(
                    (await writeAttachedWorkflowRecord(location, { ...checkpoint, revision }, current.revision))
                        .status === "written",
                );
                // Restore the record saved before plans.start while keeping the started Plan.
                const resumed = await call("validation_decision", {
                    expectedRevision: revision,
                    operationId: "resume-after-setup-start",
                    payload: { actionId: edit.actionId, answer },
                });
                assertEquals(resumed.workflow.state, "implementing");
                assertEquals((await plans.get(plan.id)).state.executionId, executionId);
            } finally {
                await worker.close();
                await fsRm(root, { recursive: true, force: true });
            }
        });
    }

    test(`CORE-VAL-23: ${host.name} receives checkpoint repair over MCP and can retry or continue past the limit`, async () => {
        const fixture = await attachedValidationFixture({ implementationPending: true });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host.id === "codex" ? ["codex"] : [])),
            cwd: fixture.root,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            ),
            stderr: "pipe",
        });
        const worker = new Client(host);
        const call = async (name: string, args: AttachedJsonObject = {}) => {
            const reply = await worker.callTool({ name, arguments: { workflowId: fixture.workflowId, ...args } });
            const result: AttachedOperationResult = JSON.parse(JSON.stringify(reply.structuredContent));
            return result;
        };
        try {
            await installCheckpointHook(fixture.root);
            await fsWriteFile(join(fixture.cwd, "marker"), "pass");
            await worker.connect(transport);
            const initial = await call("status");
            assert(initial.ok && initial.workflow.nextAction.kind === "implementation");
            const actionId = initial.workflow.nextAction.actionId;
            const first = {
                expectedRevision: initial.workflow.revision,
                operationId: "implementation-finished",
                payload: { actionId, message: "Implemented the value." },
            };
            const rejected = await call("task_completed", first);
            assert(rejected.ok && rejected.workflow.nextAction.kind === "validation", JSON.stringify(rejected));
            const repair = rejected.workflow.nextAction;
            assert(repair.request.kind === "repair");
            assertEquals(repair.request.cwd, fixture.cwd);
            assertEquals((await fixture.plan()).state.status, "in_progress");
            for (const inspectOnly of [true, false]) {
                const status = await call("status", { inspectOnly });
                assert(status.ok && status.workflow.nextAction.kind === "validation");
                assertEquals(status.workflow.state, "validating");
                assertEquals(status.workflow.nextAction.actionId, repair.actionId);
            }
            const instructions = await call("get_instructions", { actionId: repair.actionId });
            const text = JSON.stringify(instructions);
            assertStringIncludes(text, "checkpoint stdout");
            assertStringIncludes(text, "checkpoint stderr");
            assert(!/merge conflict/i.test(text));
            assertEquals(await call("task_completed", first), rejected);
            const stale = await call("task_completed", {
                ...first,
                operationId: "stale-implementation",
                expectedRevision: rejected.workflow.revision,
            });
            assert(!stale.ok && stale.rejection.code === "action_superseded", JSON.stringify(stale));

            let current = rejected.workflow;
            for (let round = 0; round < 3; round++) {
                const next = current.nextAction;
                assert(next.kind === "validation" && next.request.kind === "repair");
                const result = await call("task_completed", {
                    expectedRevision: current.revision,
                    operationId: `repair-${round}`,
                    payload: { actionId: next.actionId, message: "Try the checkpoint again." },
                });
                assert(result.ok, JSON.stringify(result));
                current = result.workflow;
            }
            const limit = current.nextAction;
            assert(limit.kind === "validation", JSON.stringify(limit));
            setExactProjectCustomSetting("mechanicalValidation", "off", fixture.root);
            const status = await call("status", { inspectOnly: true });
            assert(status.ok && status.workflow.nextAction.kind === "validation", JSON.stringify(status));
            assertEquals(status.workflow.nextAction.actionId, limit.actionId);
            const decision = await call("get_instructions", { actionId: limit.actionId });
            assertStringIncludes(JSON.stringify(decision), '"key":"ci_limit"');
            assertStringIncludes(JSON.stringify(decision), "Git hook still rejects the implementation checkpoint");
            assertEquals(await fixture.ciCount(), 0);
            const continued = await call("validation_decision", {
                expectedRevision: current.revision,
                operationId: "continue-repair",
                payload: { actionId: limit.actionId, answer: { outcome: "selected", value: "continue" } },
            });
            assert(
                continued.ok &&
                    continued.workflow.nextAction.kind === "validation" &&
                    continued.workflow.nextAction.request.kind === "repair",
                JSON.stringify(continued),
            );
            setExactProjectCustomSetting("mechanicalValidation", "auto", fixture.root);
            await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 2; // fixed\n");
            const completed = await call("task_completed", {
                expectedRevision: continued.workflow.revision,
                operationId: "checkpoint-fixed",
                payload: { actionId: continued.workflow.nextAction.actionId, message: "Fixed the value." },
            });
            assert(
                completed.ok &&
                    completed.workflow.nextAction.kind === "validation" &&
                    completed.workflow.nextAction.request.kind === "reviewer",
                JSON.stringify(completed),
            );
            assertEquals((await fixture.plan()).state.status, "implemented");
            assertEquals(await fixture.ciCount(), 1);
        } finally {
            await worker.close();
            await fixture.close();
        }
    });

    test(`CORE-REV-10: ${host.name} lists inherited changes through MCP and can approve without reading them`, async () => {
        const fixture = await attachedValidationFixture({ command: "true" });
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host.id === "codex" ? ["codex"] : [])),
            cwd: fixture.root,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            ),
            stderr: "pipe",
        });
        const client = new Client(host);
        try {
            await git(fixture.root, ["switch", "-c", "imported"]);
            await fsWriteFile(join(fixture.root, "inherited.ts"), "export const inherited = true;\n");
            await git(fixture.root, ["add", "inherited.ts"]);
            await git(fixture.root, ["commit", "-m", "Landed change"]);
            await git(fixture.root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
            await git(fixture.root, ["switch", "main"]);
            await git(fixture.cwd, ["merge", "--no-ff", "--no-edit", "imported"]);

            const started = await fixture.call("start_validation", await fixture.status());
            assert(started.ok && started.workflow.nextAction.kind === "validation");
            const { actionId } = started.workflow.nextAction;
            let workflow = started.workflow;
            await client.connect(transport);
            const call = async (name: string, payload: AttachedJsonObject) => {
                const response = await client.callTool({
                    name,
                    arguments: {
                        workflowId: workflow.workflowId,
                        operationId: crypto.randomUUID(),
                        expectedRevision: workflow.revision,
                        payload: { actionId, ...payload },
                    },
                });
                const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
                assert(result.ok, JSON.stringify(result));
                workflow = result.workflow;
                return result;
            };
            const listed = await call("review_diff", { command: "list", scope: "full" });
            const parent = await git(fixture.root, ["rev-parse", "imported"]);
            assertStringIncludes(
                listed.diff?.text.split("\n").find((line) => line.includes("inherited.ts")) ?? "",
                `Inherited change from ${parent.slice(0, 7)} — reading optional`,
            );
            await call("review_diff", { command: "show", scope: "full", path: "implementation.ts" });
            const verdict = await call("review_complete", { approved: true });
            assertEquals(verdict.workflow.nextAction.kind, "code_review");
        } finally {
            await client.close().catch(() => {});
            await transport.close().catch(() => {});
            await fixture.close();
        }
    });

    test(`${host.name} repair worker reads full diff through MCP without satisfying independent review coverage`, async () => {
        const fixture = await attachedValidationFixture();
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: bunRunArgs(CLI_PATH, "attached", "mcp", ...(host.id === "codex" ? ["codex"] : [])),
            cwd: fixture.root,
            env: Object.fromEntries(
                Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            ),
            stderr: "pipe",
        });
        const worker = new Client(host);
        try {
            await fsWriteFile(join(fixture.cwd, "marker"), "pass");
            const started = await fixture.call("start_validation", await fixture.status());
            assert(started.ok);
            const inspected = await inspectSemantic(fixture, started.workflow);
            const rejected = await fixture.call("review_complete", inspected.workflow, {
                actionId: inspected.actionId,
                approved: false,
                findings: [
                    { title: "Wrong value", requirement: "Implement value", evidence: "value is 1", status: "new" },
                ],
            });
            assert(rejected.ok && rejected.workflow.nextAction.kind === "validation");
            const action = rejected.workflow.nextAction;
            assert(action.request.kind === "repair");
            assertStringIncludes(action.request.prompt, "Wrong value");

            // A separate host process restores the already-pending repair; no new request fields are required.
            await worker.connect(transport);
            const status = await worker.callTool({ name: "status", arguments: { workflowId: fixture.workflowId } });
            assertStringIncludes(JSON.stringify(status.structuredContent), '"diffTool":"review_diff"');
            const instructions = await worker.callTool({
                name: "get_instructions",
                arguments: { workflowId: fixture.workflowId, actionId: action.actionId },
            });
            const text = JSON.stringify(instructions.structuredContent);
            assertStringIncludes(
                text,
                "get_instructions, get_artifact, read_plan, work_record_search, work_record_read, and review_diff are allowed",
            );
            assertStringIncludes(text, "latest workflow revision");
            assertEquals(text.includes("Only the reviewer may call"), false);

            let workflow = await fixture.status();
            const read = async (payload: AttachedJsonObject) => {
                const response = await worker.callTool({
                    name: "review_diff",
                    arguments: {
                        workflowId: workflow.workflowId,
                        expectedRevision: workflow.revision,
                        operationId: crypto.randomUUID(),
                        payload: { actionId: action.actionId, ...payload },
                    },
                });
                const result: AttachedOperationResult = JSON.parse(JSON.stringify(response.structuredContent));
                assert(result.ok && result.diff, JSON.stringify(result));
                assertEquals(result.workflow.revision, workflow.revision + 1);
                assertEquals(result.diff.coverage, undefined);
                workflow = result.workflow;
                return result.diff;
            };
            const full = await getWorktreeReviewDiff(fixture.cwd, "main");
            const listed = await read({ command: "list", scope: "full" });
            assertEquals(listed, readReviewDiff({ full }, { command: "list", scope: "full" }));
            let pages = 0;
            for (const file of parseDiffFiles(full)) {
                let offsetBytes = 0;
                while (offsetBytes < file.byteLength) {
                    const params = { command: "show", scope: "full", path: file.path, offsetBytes, maxBytes: 128 };
                    const page = await read(params);
                    const expected = readReviewDiff({ full }, params);
                    delete expected.coverage;
                    assertEquals(page, expected);
                    assert(page.details.nextOffsetBytes! > offsetBytes);
                    offsetBytes = page.details.nextOffsetBytes!;
                    pages++;
                }
            }
            assert(pages > parseDiffFiles(full).length, "The worker must exercise truncated diff pages.");
            const saved = await loadAttachedWorkflowRecord(locateAttachedWorkflows(fixture.root), fixture.workflowId);
            assert(saved.status === "found");
            assertEquals(saved.record.validation?.coverage, []);

            const wrongRole = await fixture.call("review_complete", workflow, {
                actionId: action.actionId,
                approved: true,
            });
            assert(!wrongRole.ok && wrongRole.rejection.code === "action_superseded");
            await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 2;\n");
            const changed = await read({ command: "show", path: "implementation.ts" });
            assertStringIncludes(changed.text, "+export const value = 2;");
            const repaired = await fixture.call("task_completed", workflow, {
                actionId: action.actionId,
                message: "- Fixed the value finding and checked the implementation.",
            });
            assert(repaired.ok && repaired.workflow.nextAction.kind === "validation");
            const next = repaired.workflow.nextAction;
            assert(next.request.kind === "reviewer");
            const stale = await fixture.call("review_diff", repaired.workflow, {
                actionId: action.actionId,
                command: "list",
            });
            assert(!stale.ok && stale.rejection.code === "action_superseded");
            const unread = await fixture.call("review_complete", repaired.workflow, {
                actionId: next.actionId,
                approved: true,
            });
            assert(!unread.ok);
            assertEquals(unread.rejection.code, "action_superseded");
            assertStringIncludes(unread.rejection.message, "Review is incomplete");
        } finally {
            await worker.close().catch(() => {});
            await transport.close().catch(() => {});
            await fixture.close();
        }
    });
}

test("CORE-VAL-23: a checkpoint rejection claims validation outside the record lock and recovers its receipt", async () => {
    const fixture = await attachedValidationFixture({ implementationPending: true });
    try {
        await installCheckpointHook(fixture.root);
        const initial = await fixture.status();
        assert(initial.nextAction.kind === "implementation");
        const args = {
            workflowId: fixture.workflowId,
            expectedRevision: initial.revision,
            operationId: "interrupted-completion",
            evidence: EVIDENCE,
            payload: { actionId: initial.nextAction.actionId, message: "Implemented the value." },
        };
        const { workflowsDir } = locateAttachedWorkflows(fixture.root);
        const controller = new AbortController();
        controller.abort();
        let claimObserved = false;
        const aborted = await runAttachedOperation("task_completed", fixture.root, JSON.stringify(args), {
            get signal() {
                assert(
                    !existsSync(join(workflowsDir, `${fixture.workflowId}.lock`)),
                    "Validation held the Attached record lock.",
                );
                const saved = JSON.parse(readFileSync(join(workflowsDir, `${fixture.workflowId}.json`), "utf8"));
                assertEquals(saved.state, "validating");
                assertEquals(saved.validation.operationId, args.operationId);
                assert(saved.validation.holder?.token);
                claimObserved = true;
                return controller.signal;
            },
        });
        assert(!aborted.ok && claimObserved, JSON.stringify(aborted));
        const recovered = await fixture.call("start_validation", await fixture.status());
        assert(
            recovered.ok &&
                recovered.workflow.nextAction.kind === "validation" &&
                recovered.workflow.nextAction.request.kind === "repair",
            JSON.stringify(recovered),
        );
        const replay = await runAttachedOperation("task_completed", fixture.root, JSON.stringify(args));
        assert(replay.ok && replay.operation === "task_completed", JSON.stringify(replay));
        assertEquals(replay.workflow.nextAction, recovered.workflow.nextAction);
    } finally {
        await fixture.close();
    }
});

test("MCP status is compact by default and workers fetch complete current instructions", async () => {
    const fixture = await attachedValidationFixture();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp"),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    const policy = "Exact home reviewer policy marker: preserve every instruction byte-for-byte.";
    try {
        const practice = join(getHomeDir(), ".wld/agents/shared-practice/review-practice.md");
        await fsMkdir(join(getHomeDir(), ".wld/agents/shared-practice"), { recursive: true });
        await fsWriteFile(practice, `---\nname: MCP reviewer policy\n---\n\n${policy}\n`);
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        const started = await fixture.call("start_validation", await fixture.status());
        assert(started.ok && started.workflow.nextAction.kind === "validation");
        assert(started.workflow.nextAction.request.kind === "reviewer");
        const requestPrompt = started.workflow.nextAction.request.prompt;
        await client.connect(transport);
        const plan = await submitReview(fixture.root);
        const planPoll = await client.callTool({
            name: "status",
            arguments: { workflowId: plan.workflowId },
        });
        const compactPlan: CompactStatus = JSON.parse(JSON.stringify(planPoll.structuredContent));
        assert(compactPlan.ok);
        assertEquals(compactPlan.workflow.nextAction.kind, "review");
        assertEquals(compactPlan.workflow.revision, plan.revision);
        assertEquals(compactPlan.workflow.originHost, EVIDENCE.host);
        assertEquals(compactPlan.workflow.requestSummary, "Add a dark mode toggle");
        assertEquals(Object.keys(JSON.parse(JSON.stringify(planPoll.structuredContent))).sort(), [
            "ok",
            "operation",
            "review",
            "workflow",
        ]);
        const planPollText = JSON.stringify(planPoll.structuredContent);
        const planNextAction = JSON.parse(planPollText).workflow.nextAction;
        assertEquals(Object.keys(planNextAction).sort(), ["actionId", "chatPending", "kind", "planName", "round"]);
        assert(
            planPollText.length < 5_000,
            `Compact Plan status returned ${planPollText.length} serialized characters`,
        );
        const fullPlanResponse = await client.callTool({ name: "status", arguments: { workflowId: plan.workflowId } });
        const fullPlan: AttachedOperationResult = JSON.parse(JSON.stringify(fullPlanResponse.structuredContent));
        assert(fullPlan.ok && fullPlan.workflow.nextAction.kind === "review");
        assertEquals(fullPlan.workflow.review?.status, "pending");

        assert(plan.review);
        const opened = await openAttachedReviewRound(fixture.root, plan.workflowId);
        assert(opened.kind === "opened");
        await saveAttachedReviewChat(
            fixture.root,
            plan.workflowId,
            plan.review.actionId,
            { feedback: "Pending parity question" },
            opened.basis.displayedVersion,
        );
        const chatArguments = { workflowId: plan.workflowId, actionId: plan.review.actionId };
        const pendingResponse = await client.callTool({ name: "get_pending_chat", arguments: chatArguments });
        const pendingCli = await spawnAttachedCli("get_pending_chat", fixture.root, {
            ...chatArguments,
            evidence: EVIDENCE,
        });
        assertEquals(pendingCli.code, 0, pendingCli.stderr);
        assert(pendingCli.result.ok && "chat" in pendingCli.result);
        assertEquals(pendingCli.result.chat.message, "Pending parity question");
        assertEquals(pendingCli.result.operation, "get_pending_chat");
        assertEquals(pendingCli.result, pendingResponse.structuredContent);

        const compactResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: fixture.workflowId },
        });
        type CompactStatus = {
            ok: boolean;
            operation: string;
            workflow: {
                workflowId: string;
                originHost: string;
                requestSummary: string;
                revision: number;
                state: string;
                nextAction: { kind: string; actionId: string | null; round: number | null; chatPending: boolean };
                review: { round: number; status: string; outcome: string | null } | null;
            };
        };
        const compact: CompactStatus = JSON.parse(JSON.stringify(compactResponse.structuredContent));
        assert(compact.ok);
        assertEquals(compact.operation, "status");
        assertEquals(compact.workflow.workflowId, fixture.workflowId);
        assertEquals(compact.workflow.revision, started.workflow.revision);
        assertEquals(compact.workflow.originHost, EVIDENCE.host);
        assertEquals(compact.workflow.requestSummary, "Implement the value");
        assertEquals(compact.workflow.nextAction.kind, "validation");
        assertEquals(compact.workflow.nextAction.chatPending, false);
        assertEquals(Object.keys(JSON.parse(JSON.stringify(compactResponse.structuredContent))).sort(), [
            "ok",
            "operation",
            "workflow",
        ]);
        assertEquals(Object.keys(compact.workflow).sort(), [
            "nextAction",
            "originHost",
            "plan",
            "requestSummary",
            "review",
            "revision",
            "state",
            "workflowId",
        ]);
        assertEquals(Object.keys(compact.workflow.nextAction).sort(), [
            "actionId",
            "chatPending",
            "instructionsAvailable",
            "kind",
            "request",
            "round",
        ]);
        const compactText = JSON.stringify(compactResponse.structuredContent);
        const contentText = JSON.stringify(compactResponse.content);
        assertStringIncludes(contentText, "workflowId");
        assertEquals(contentText.includes(policy), false);
        assert(compactText.length < 5_000, `Compact status returned ${compactText.length} serialized characters`);

        const instructionsResponse = await client.callTool({
            name: "get_instructions",
            arguments: { workflowId: fixture.workflowId, actionId: started.workflow.nextAction.actionId },
        });
        const instructions: { ok: boolean; workflowId: string; actionId: string; instructions: { text: string } } =
            JSON.parse(JSON.stringify(instructionsResponse.structuredContent));
        assert(instructions.ok);
        assertEquals(instructions.workflowId, fixture.workflowId);
        assertStringIncludes(instructions.instructions.text, policy);
        assertStringIncludes(instructions.instructions.text, requestPrompt);
        const artifactResponse = await client.callTool({
            name: "get_artifact",
            arguments: {
                workflowId: fixture.workflowId,
                actionId: started.workflow.nextAction.actionId,
                artifact: "prompt",
                maxBytes: 64,
            },
        });
        const artifact: { ok: boolean; content: string; truncated: boolean; nextOffsetBytes: number } = JSON.parse(
            JSON.stringify(artifactResponse.structuredContent),
        );
        assert(artifact.ok && artifact.truncated);
        assertEquals(artifact.content, requestPrompt.slice(0, 64));
        assertEquals(artifact.nextOffsetBytes, 64);
        const [instructionsCli, artifactCli, cli] = await Promise.all([
            spawnAttachedCli("get_instructions", fixture.root, {
                workflowId: fixture.workflowId,
                actionId: started.workflow.nextAction.actionId,
                evidence: EVIDENCE,
            }),
            spawnAttachedCli("get_artifact", fixture.root, {
                workflowId: fixture.workflowId,
                actionId: started.workflow.nextAction.actionId,
                artifact: "prompt",
                maxBytes: 64,
                evidence: EVIDENCE,
            }),
            spawnAttachedCli("status", fixture.root, {
                workflowId: fixture.workflowId,
                evidence: EVIDENCE,
            }),
        ]);
        for (const [operation, read, response] of [
            ["get_instructions", instructionsCli, instructionsResponse],
            ["get_artifact", artifactCli, artifactResponse],
        ] as const) {
            assertEquals(read.code, 0, read.stderr);
            assertEquals(read.result, response.structuredContent);
            assertEquals(read.result.operation, operation);
        }
        assert(cli.result.ok);
        assertEquals(cli.result, compactResponse.structuredContent);
        assertEquals("instructions" in cli.result, false);
        assertEquals(JSON.stringify(cli.result).includes("fullDiff"), false);
        assertEquals(JSON.stringify(cli.result).includes("repairDiff"), false);
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP returns reviewer artifact references and pages the canonical diff", async () => {
    const fixture = await attachedValidationFixture();
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp"),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        const workflow = await fixture.status();
        const args = {
            operationId: "validation-parity",
            workflowId: workflow.workflowId,
            expectedRevision: workflow.revision,
            payload: {},
        };
        const cli = await spawnAttachedCli("start_validation", fixture.root, { ...args, evidence: EVIDENCE });
        const mcp = await client
            .connect(transport)
            .then(() => client.callTool({ name: "start_validation", arguments: args }));
        const received: AttachedOperationResult = JSON.parse(JSON.stringify(mcp.structuredContent));
        assert(received.ok && received.workflow.nextAction.kind === "validation");
        const action = received.workflow.nextAction;
        assert(action.request.kind === "reviewer");
        assert(cli.result.ok && cli.result.workflow.nextAction.kind === "validation");
        assertEquals(cli.result, received);
        const handoffText = JSON.stringify(mcp.structuredContent);
        assertEquals(handoffText.includes("fullDiff"), false);
        assertEquals(handoffText.includes("repairDiff"), false);
        assertEquals("prompt" in action.request, false);
        assertStringIncludes(handoffText, "review_diff");
        const listed = await client.callTool({
            name: "review_diff",
            arguments: {
                ...args,
                operationId: "diff-list-parity",
                expectedRevision: received.workflow.revision,
                payload: { actionId: action.actionId, command: "list" },
            },
        });
        const listResult: AttachedOperationResult = JSON.parse(JSON.stringify(listed.structuredContent));
        assert(listResult.ok && listResult.diff);
        assertEquals(listResult.diff.coverage, undefined);
        const listCli = await spawnAttachedCli("review_diff", fixture.root, {
            ...args,
            evidence: EVIDENCE,
            operationId: "diff-list-parity",
            expectedRevision: received.workflow.revision,
            payload: { actionId: action.actionId, command: "list" },
        });
        assert(listCli.result.ok && listCli.result.diff);
        assertEquals(listCli.result.diff, listResult.diff);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP actions and status do not inline oversized review artifacts", async () => {
    const oversizedPlanMarker = "oversized-plan-body-marker-".repeat(3000);
    const fixture = await attachedValidationFixture({ planMarkdown: `# Approved Plan\n\n${oversizedPlanMarker}` });
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp"),
        cwd: fixture.root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "pass");
        await fsWriteFile(
            join(fixture.cwd, "implementation.ts"),
            `export const value = 2;\n// ${oversizedPlanMarker}\n`,
        );
        const before = await fixture.status();
        await client.connect(transport);
        const started = await client.callTool({
            name: "start_validation",
            arguments: {
                operationId: "oversized-review-start",
                workflowId: fixture.workflowId,
                expectedRevision: before.revision,
                payload: {},
            },
        });
        const startPayload = JSON.stringify({ content: started.content, structuredContent: started.structuredContent });
        assertEquals(
            startPayload.includes(oversizedPlanMarker),
            false,
            "start_validation inlined the Plan/diff payload",
        );
        assert(startPayload.length < 12_000, `start_validation returned ${startPayload.length} serialized characters`);

        const startResult: AttachedOperationResult = JSON.parse(JSON.stringify(started.structuredContent));
        assert(startResult.ok && startResult.workflow.nextAction.kind === "validation");
        assert(startResult.workflow.nextAction.request.kind === "reviewer");
        const diffList = await client.callTool({
            name: "review_diff",
            arguments: {
                operationId: "oversized-diff-list",
                workflowId: fixture.workflowId,
                expectedRevision: startResult.workflow.revision,
                payload: { actionId: startResult.workflow.nextAction.actionId, command: "list" },
            },
        });
        const listed: AttachedOperationResult = JSON.parse(JSON.stringify(diffList.structuredContent));
        assert(listed.ok && listed.diff);
        const diffPage = await client.callTool({
            name: "review_diff",
            arguments: {
                operationId: "oversized-diff-page",
                workflowId: fixture.workflowId,
                expectedRevision: listed.workflow.revision,
                payload: {
                    actionId: startResult.workflow.nextAction.actionId,
                    command: "show",
                    path: "implementation.ts",
                    maxBytes: 1024,
                },
            },
        });
        const paged: AttachedOperationResult = JSON.parse(JSON.stringify(diffPage.structuredContent));
        assert(paged.ok && paged.diff);
        assertEquals(paged.diff.details.truncated, true);
        assertEquals(paged.diff.details.nextOffsetBytes, 1024);

        const status = await client.callTool({ name: "status", arguments: { workflowId: fixture.workflowId } });
        const statusPayload = JSON.stringify({ content: status.content, structuredContent: status.structuredContent });
        assertEquals(
            statusPayload.includes(oversizedPlanMarker),
            false,
            "default status inlined the Plan/diff payload",
        );
        assert(statusPayload.length < 12_000, `status returned ${statusPayload.length} serialized characters`);
        const cliStatus = await spawnAttachedCli("status", fixture.root, {
            workflowId: fixture.workflowId,
            evidence: EVIDENCE,
        });
        assertEquals(cliStatus.result, status.structuredContent);
        assertEquals(JSON.stringify(cliStatus.result).includes(oversizedPlanMarker), false);
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fixture.close();
    }
});

test("MCP status waits for a browser decision without polling full workflow content", async () => {
    const root = await projectFixture.checkout({ prefix: "runwield-mcp-review-wait-" });
    const workflow = await submitReview(root);
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: bunRunArgs(CLI_PATH, "attached", "mcp"),
        cwd: root,
        env: Object.fromEntries(
            Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
        ),
        stderr: "pipe",
    });
    const client = new Client({ name: EVIDENCE.host, version: EVIDENCE.hostVersion });
    try {
        await client.connect(transport);
        const initialResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: workflow.workflowId },
        });
        const initial: {
            workflow: { revision: number; state: string };
            review: { url: string };
        } = JSON.parse(JSON.stringify(initialResponse.structuredContent));
        const timeoutResponse = await client.callTool({
            name: "status",
            arguments: { workflowId: workflow.workflowId, waitForRevision: initial.workflow.revision, timeoutMs: 20 },
        });
        const timedOut: { workflow: { revision: number } } = JSON.parse(
            JSON.stringify(timeoutResponse.structuredContent),
        );
        assertEquals(timedOut.workflow.revision, initial.workflow.revision);

        const waiting = client.callTool({
            name: "status",
            arguments: {
                workflowId: workflow.workflowId,
                waitForRevision: initial.workflow.revision,
                timeoutMs: 10_000,
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const url = new URL(initial.review.url);
        const html = await (await fetch(url)).text();
        const embedded = html.match(/<script[^>]*data-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
        assert(embedded, "Expected browser review revision payload");
        const { reviewRevision, documentRevision } = JSON.parse(embedded);
        const decision = await fetch(new URL(`/api/review/decision${url.search}`, url), {
            method: "POST",
            body: JSON.stringify({
                approvalAction: "run",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
                reviewRevision,
                documentRevision,
            }),
        });
        assertEquals(decision.status, 200);
        await decision.text();
        const decisionAcknowledgedAt = Date.now();
        const completed = await waiting;
        const result: { workflow: { revision: number; state: string; nextAction: { kind: string } } } = JSON.parse(
            JSON.stringify(completed.structuredContent),
        );
        assert(result.workflow.revision > initial.workflow.revision);
        assertEquals(result.workflow.state, "plan_ready");
        assertEquals(result.workflow.nextAction.kind, "plan_ready");
        assert(Date.now() - decisionAcknowledgedAt < 5000, "Long-poll did not return soon after the browser decision.");
    } finally {
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
        await fsRm(root, { recursive: true });
    }
});

test("Claude validation command requires fresh workers, direct MCP inspection, and no publication", async () => {
    const text = (
        await fsReadFile(new URL("../../../../../plugins/claude/commands/validate.md", import.meta.url), "utf8")
    ).replace(/\s+/g, " ");
    for (const required of [
        "fresh",
        "review_diff",
        "review_complete",
        "task_completed",
        "validation_decision",
        "MCP_TOOL_TIMEOUT=600000",
        "code_review",
        "recorder",
        "work_record_completed",
        "delivered",
        "Do not claim Verified",
        "Do not map or reinterpret fields",
        "another fresh reviewer",
        "get_instructions",
        "get_pending_chat",
        "waitForRevision",
        "timeoutMs",
        "Show the exact Core prompt and options to the user in plain text before submitting any answer",
        'End the turn on `retryWith: "owner"`',
        "only after a new request from the user to resume validation",
        "Do not guess",
        "chatPending",
    ]) {
        assertStringIncludes(text, required);
    }
    assertStringIncludes(text, "do not fabricate read receipts");
});

type PluginServerConfig = { timeout: number };
type PluginServersConfig = { runwield: PluginServerConfig };
type PluginMcpConfig = { mcpServers: PluginServersConfig };
test("the plugin backs up validation keep-alive with a long server timeout", async () => {
    const config: PluginMcpConfig = JSON.parse(
        await fsReadFile(new URL("../../../../../plugins/claude/.mcp.json", import.meta.url), "utf8"),
    );
    assert(
        config.mcpServers.runwield.timeout >= 600_000,
        "The server must allow the documented ten-minute tool timeout.",
    );
});
