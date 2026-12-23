import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { createValidationProgress, type ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { getRemoteSessionOwner } from "@runwield/session-runtime/persistence/file-store";
import { recordNormalizedWorkflowContext, appendExecutionWorkflowSnapshot } from "@runwield/session-runtime/transcript";
import { parseRemoteSessionTranscript } from "@runwield/session-runtime/persistence/jsonl";
import {
    assertRemoteStorageAbsent,
    withRemoteRuntimeFixture,
    withRemoteWorkflowFixture,
} from "./testing/remote-runtime-test-fixture.ts";
import {
    deliveryStore,
    finishFixturePlan,
    readWorkflowResult,
    writeFixturePlan,
} from "./testing/remote-runtime-workflows-fixture.ts";
import { seedLaptopRecords } from "./testing/remote-records-reads-fixture.ts";
import { join } from "node:path";
import { TASK_COMPLETION_CUSTOM_TYPE } from "@runwield/workflow/completion-outbox";
import { setCustomSetting } from "@runwield/pi-ai/settings";

for (const [proof, enabled] of [
    ["missing", true],
    ["mismatch", true],
    ["exact", true],
    ["exact", false],
] as const) {
    test(`remote QUICK_FIX resume with ${proof} attempt proof and Manual QA ${enabled ? "on" : "unset"}`, async () => {
        await withRemoteWorkflowFixture(async (f) => {
            const planName = "quick-fix";
            await writeFixturePlan(
                f.remoteProject,
                {
                    name: planName,
                    body: "# Named Quick Fix\n",
                    settings: { classification: "QUICK_FIX" },
                },
                true,
            );
            const validationLog = join(f.remoteProject, "validation-runs.txt");
            const validationScript = join(f.remoteProject, "validation.sh");
            await writeFile(validationScript, `printf 'ran\\n' >> "${validationLog}"\n`);
            await setCustomSetting("verification_command", `sh "${validationScript}"`, "project", f.remoteProject);
            f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Current conversation.")));
            const original = await f.start();
            await original.read();
            await original.send({ kind: "turn", text: "Create saved history." });
            const { savedId } = await original.read();
            assert(savedId);
            await original.send({ kind: "workflow-execute", planName });
            const execution = await readWorkflowResult(original);
            assertEquals(execution.result?.error, undefined, JSON.stringify(execution));
            const activeWorkflow = execution.activeWorkflow;
            assert(activeWorkflow?.executionId, JSON.stringify(execution));
            await original.close();

            const operation = await f.control.begin(savedId);
            const owner = getRemoteSessionOwner(operation);
            let sequence = 0;
            const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
            const manager = SessionManager.inMemory(
                f.remoteProject,
                undefined,
                parseRemoteSessionTranscript(hydrated.contents),
            );
            const previous = manager.getEntries().length;
            const restoredWorkflow =
                proof === "missing"
                    ? { ...activeWorkflow, executionId: undefined, worktreeId: undefined }
                    : activeWorkflow;
            appendExecutionWorkflowSnapshot(manager, restoredWorkflow);
            const completionId = crypto.randomUUID();
            manager.appendCustomEntry(TASK_COMPLETION_CUSTOM_TYPE, {
                version: 1,
                state: "accepted",
                completionId,
                owner: "root",
                agentName: "engineer",
                timestampMs: Date.now(),
                report: "Saved Quick Fix completion.",
                workflow:
                    proof === "mismatch" ? { ...restoredWorkflow, executionId: crypto.randomUUID() } : restoredWorkflow,
            });
            for (const entry of manager.getEntries().slice(previous)) {
                owner.handle({
                    operation,
                    sequence: sequence++,
                    kind: "append",
                    contents: JSON.stringify(entry) + "\n",
                });
            }
            await f.control.close(operation);

            if (enabled) await setCustomSetting("generateManualQaChecklist", true, "project", f.remoteProject);
            const resumed = await f.start();
            await resumed.read();
            await resumed.send({ kind: "load", sessionId: savedId });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.activeWorkflow?.planName, proof === "missing" ? undefined : planName);
            assertEquals(
                loaded.activeWorkflow?.triageMeta.classification,
                proof === "missing" ? undefined : "QUICK_FIX",
            );
            const modelCalls = f.modelRequests.length;
            const qaPrompts: boolean[] = [];
            f.setModelResponseFactory((context) => {
                qaPrompts.push(JSON.stringify(context.messages.at(-1)).includes("Call manual_qa_completed"));
                return fauxAssistantMessage(
                    fauxToolCall("manual_qa_completed", {
                        checklistMarkdown: "Confirm the Quick Fix.\n- [ ] Check the expected behavior.",
                    }),
                );
            });
            await resumed.send({ kind: "turn", text: "resume", agentName: "engineer" });
            const result = await resumed.read();
            assertEquals(result.ok, true, JSON.stringify(result));
            const expectQa = proof === "exact" && enabled;
            assertEquals(f.modelRequests.length - modelCalls, expectQa ? 1 : 0);
            assertEquals(qaPrompts, expectQa ? [true] : []);
            assertEquals(
                result.workflowSystemStatuses?.some(({ message }) =>
                    message.includes("Making the quick fix test list"),
                ) ?? false,
                expectQa,
            );
            assertEquals(
                result.workflowSystemStatuses?.some(({ message }) =>
                    message.includes("cannot be matched to its original execution"),
                ),
                proof !== "exact",
            );
            const transcript = (await f.control.list(savedId))[0].contents!;
            assert(transcript.includes(completionId));
            assertEquals(transcript.includes("runwield.manual_qa_checklist"), expectQa);
            assertEquals(
                transcript.includes(`"state":"consumed","completionId":"${completionId}"`),
                proof === "exact",
                JSON.stringify({ loaded: loaded.activeWorkflow, result }),
            );
            assertEquals(
                await readFile(join(f.remoteProject, "validation-runs.txt"), "utf8").catch(() => null),
                proof === "exact" ? "ran\n" : null,
            );
            await resumed.close();
            await assertRemoteStorageAbsent(f);
        });
    });
}

test("remote reconnect reconciles confirmed legacy completion from remote Plan evidence without rewriting it", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Retain legacy completion evidence." });
        const ready = await client.read();
        assert(ready.savedId);
        const plan = await writeFixturePlan(
            f.remoteProject,
            {
                name: "laptop-only",
                body: "# Confirmed remote delivery\n",
                settings: { classification: "QUICK_FIX" },
            },
            true,
        );
        const settled = await finishFixturePlan(f.remoteProject, plan.id);
        await client.close();
        const resumed = await f.start();
        await resumed.read();
        for (const proof of ["missing", "mismatch", "exact"] as const) {
            const recorded: ActiveExecutionWorkflow | undefined =
                proof === "missing"
                    ? undefined
                    : {
                          planName: plan.name,
                          triageMeta: { planId: plan.id, classification: "QUICK_FIX" },
                          executionAgent: "engineer",
                          executionId: proof === "exact" ? settled.state.executionId : crypto.randomUUID(),
                      };
            await seedLaptopRecords(f, ready.savedId, "planning", undefined, plan.id, undefined, recorded);
            const before = (await f.control.list(ready.savedId))[0].contents;
            await resumed.send({ kind: "load", sessionId: ready.savedId });
            const loaded = await resumed.read();
            assertEquals(loaded.ok, true, loaded.error);
            assertEquals(loaded.workflowContext?.status, proof === "exact" ? "verified" : "implemented", proof);
            assertEquals((await f.control.list(ready.savedId))[0].contents, before);
        }
        assertEquals(f.modelRequests.length, 1);
        await resumed.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("remote reconnect releases only the active owner of the current settled delivery", async () => {
    await withRemoteWorkflowFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const client = await f.start();
        try {
            await client.read();
            await client.send({ kind: "turn", text: "Create the saved Session." });
            const first = await client.read();
            const sessionId = first.savedId;
            assert(sessionId);
            const planName = "reconnect-delivery";
            const { id: planId } = await writeFixturePlan(
                f.remoteProject,
                {
                    name: planName,
                    body: "# Current Plan\n",
                    settings: { classification: "PLANNED_CHANGE", executionAgent: "engineer" },
                },
                true,
            );
            const settled = await finishFixturePlan(f.remoteProject, planId);
            const attemptId = settled.state.executionId;
            const workflow: ActiveExecutionWorkflow = {
                planName,
                executionAgent: "engineer",
                projectRoot: f.remoteProject,
                executionCwd: f.remoteProject,
                executionStarted: true,
                executionMode: "non_git_in_place",
                executionId: attemptId,
                triageMeta: { planId, classification: "PLANNED_CHANGE" },
            };
            const next = await writeFixturePlan(
                f.remoteProject,
                {
                    name: "newer-plan",
                    body: "# Newer Plan",
                    settings: { classification: "PLANNED_CHANGE" },
                },
                true,
            );
            const { plans } = deliveryStore(f);
            const nextWriter = await plans.lock(next.id, "fixture");
            const nextExecution = await plans.start(nextWriter, undefined, { mode: "non_git_in_place" });
            await plans.unlock(nextWriter);
            for (const scenario of ["settled", "different-plan", "different-attempt", "cleared"] as const) {
                const active =
                    scenario === "different-plan"
                        ? {
                              ...workflow,
                              planName: next.name,
                              executionId: nextExecution.state.executionId,
                              triageMeta: { ...workflow.triageMeta, planId: next.id },
                          }
                        : scenario === "different-attempt"
                          ? { ...workflow, executionId: "second-in-place-attempt" }
                          : scenario === "cleared"
                            ? null
                            : workflow;
                const operation = await f.control.begin(sessionId);
                const owner = getRemoteSessionOwner(operation);
                let sequence = 0;
                const hydrated = owner.handle({ operation, sequence: sequence++, kind: "hydrate", contents: "" });
                const manager = SessionManager.inMemory(
                    f.remoteProject,
                    undefined,
                    parseRemoteSessionTranscript(hydrated.contents),
                );
                const previous = manager.getEntries().length;
                recordNormalizedWorkflowContext(manager, {
                    planId,
                    planName,
                    status: "reviewed",
                    validationProgress: createValidationProgress({ outcome: "running", stage: "merge" }),
                });
                appendExecutionWorkflowSnapshot(manager, active);
                for (const entry of manager.getEntries().slice(previous)) {
                    owner.handle({
                        operation,
                        sequence: sequence++,
                        kind: "append",
                        contents: JSON.stringify(entry) + "\n",
                    });
                }
                await f.control.close(operation);
                const before = (await f.control.list(sessionId))[0].contents;
                await client.send({ kind: "load", sessionId });
                const loaded = await client.read();
                assertEquals(loaded.ok, true, loaded.error);
                assertEquals(
                    loaded.workflowContext?.validationProgress?.outcome,
                    scenario === "settled" ? "verified" : "paused",
                    scenario,
                );
                assertEquals(
                    loaded.activeWorkflow?.triageMeta.planId,
                    scenario === "different-plan" ? next.id : undefined,
                    scenario,
                );
                assertEquals(
                    loaded.activeWorkflow?.executionId,
                    scenario === "different-plan" ? nextExecution.state.executionId : undefined,
                    scenario,
                );
                assertEquals((await f.control.list(sessionId))[0].contents, before);
            }
            assertEquals(f.modelRequests.length, 1);
        } finally {
            await client.close();
        }
        await assertRemoteStorageAbsent(f);
    });
});

test("remote turn hydration checks initial tutorial identity against committed laptop associations", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved context.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create saved history." });
        const first = await client.read();
        assert(first.savedId);
        await seedLaptopRecords(f, first.savedId, "planning", null);
        await client.send({
            kind: "turn-tutorial",
            initialTutorial: {
                version: 1,
                guidanceEnabled: true,
                recapShown: false,
                shownExplanationIds: ["hydrated"],
                planId: "laptop-only-plan",
            },
        });
        const applied = await client.read();
        assertEquals(applied.ok, true, applied.error);
        assertEquals(applied.tutorialContext?.planId, "laptop-only-plan");
        assertEquals(applied.tutorialContext?.shownExplanationIds, ["hydrated"]);
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("remote Plan lookup keeps a saved Session visible while another channel is open", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("Saved history.")));
        const first = await f.start();
        await first.read();
        await first.send({ kind: "turn", text: "Create the associated Session." });
        const saved = await first.read();
        assert(saved.savedId);
        await seedLaptopRecords(f, saved.savedId);
        await first.close();
        const second = await f.start();
        await second.read();
        await second.send({ kind: "turn", text: "Create the querying Session." });
        assertEquals((await second.read()).ok, true);
        const operation = await f.control.begin(saved.savedId);
        const owner = getRemoteSessionOwner(operation);
        owner.handle({ operation, sequence: 0, kind: "hydrate", contents: "" });
        try {
            await second.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
            const active = (await second.read()).candidates![0];
            assertEquals(active.runwieldSessionId, saved.savedId);
            assert(f.store.getCurrentSessionSegment(saved.savedId));
        } finally {
            await f.control.close(operation);
        }
        await second.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        const uncertain = (await second.read()).candidates![0];
        assertEquals(uncertain.runwieldSessionId, saved.savedId);
        await second.close();
        await assertRemoteStorageAbsent(f);
    });
});

test("normal record reads omit project history; Plan Session lookup requests its own bounded projection on the save channel", async () => {
    await withRemoteRuntimeFixture(async (f) => {
        f.setModelResponseFactory(() => fauxAssistantMessage(fauxText("A small normal turn.")));
        const client = await f.start();
        await client.read();
        await client.send({ kind: "turn", text: "Create committed history." });
        const first = await client.read();
        assert(first.savedId);
        await seedLaptopRecords(f, first.savedId);
        let normalReads = 0;
        let lookups = 0;
        f.policy.handle = async (request, path, response) => {
            if (path === "/session/request" && request.kind === "records" && response.ok) {
                const result = await response.clone().json();
                const records = JSON.parse(result.contents);
                assertEquals(records.planSessions, [], "A normal turn must not project other Session transcripts");
                normalReads++;
            }
            if (path === "/session/request" && request.kind === "plan-sessions") {
                assertEquals(JSON.parse(request.contents), { planId: "laptop-only-plan" });
                lookups++;
            }
            return response;
        };
        await client.send({ kind: "turn", text: "Do not scan project history." });
        assertEquals((await client.read()).ok, true);
        assert(normalReads > 0);
        assertEquals(lookups, 0);
        await client.send({ kind: "plan-sessions", planId: "laptop-only-plan" });
        assertEquals((await client.read()).candidates?.length, 1);
        assertEquals(lookups, 1);
        await client.close();
        await assertRemoteStorageAbsent(f);
    });
});
