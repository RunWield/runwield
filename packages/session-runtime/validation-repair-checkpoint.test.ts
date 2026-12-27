import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { getSettingsManager } from "@runwield/pi-ai/settings";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { ValidationHostShutdown } from "@runwield/workflow/host-contract";
import { readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { HostedSession } from "./hosted-session.ts";
import { openLocalFileSessionStore } from "./persistence.ts";
import { createInteractiveSessionRuntime } from "./services.ts";
import { createValidationSessionPort } from "./validation-session-adapter.ts";

async function fixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "runwield-repair-checkpoint-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const draft = await plans.write({ name: "feature", body: "# Feature\n\nImplement the documented behavior." });
    const writer = await plans.lock(draft.id, "validation");
    const approved = await plans.approve(draft.id, approvalHash(draft.body), writer);
    const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    const plan = await plans.advance(writer, { type: "implement" }, planRevision(started));
    await workflowValidationCommand.save(root, "true", "exact-project");
    const ref = {
        projectRoot: project.root,
        planName: plan.name,
        expectedPlanId: plan.id,
        expectedExecutionId: plan.state.executionId,
        writer,
    };
    const save = (hostResume?: ValidationHostResume, signal?: AbortSignal) =>
        runValidationAttempt({ ...ref, hostResume, runtime: { kind: "host", signal } });
    return { project, plan, plans, writer, ref, save };
}

async function managedExecutionFixture(t: TestContext) {
    const root = await mkdtemp(join(tmpdir(), "runwield-ci-handoff-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { plans } = openPlanStore(await projects.open(root));
    workflowExecutionPreferences.rememberNonGitConsent(root, "featurePlan");
    const faux = fauxProvider({ provider: `ci-handoff-${crypto.randomUUID()}`, tokensPerSecond: 0 });
    const models = await getModelRuntime();
    models.registerNativeProvider(faux.provider);
    await models.setRuntimeApiKey(faux.provider.name, "fixture-key");
    const settings = getSettingsManager(root);
    settings.setDefaultModelAndProvider(faux.provider.name, faux.getModel().id);
    await settings.flush();
    await workflowValidationCommand.save(
        root,
        "if [ ! -f check-ran ]; then touch check-ran; echo 'compilation failed'; exit 1; fi",
        "exact-project",
    );
    const store = openLocalFileSessionStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore: store });
    t.after(async () => {
        await runtime.closeAllSessions();
        store.close();
    });
    const { sessionId } = await runtime.createSession({ cwd: root, agentName: "planner" });
    const managed = runtime.getSessionSnapshot(sessionId)?.managed;
    assert(managed);
    runtime.setInteractionAdapter(sessionId, {
        supportsInteraction: () => true,
        requestInteraction(request) {
            assert.equal(request.type, "plan_review");
            return { outcome: "accepted", _meta: { approved: true, approvalAction: "run" } };
        },
    });
    return {
        runtime,
        sessionId,
        faux,
        store,
        plan: () => plans.get("feature"),
        segmentKinds: () => store.listSessionTranscriptSegments(managed.runwieldSessionId).map(({ kind }) => kind),
    };
}

const submitPlan = () =>
    fauxAssistantMessage(fauxToolCall("write_plan", { name: "feature", body: "# Feature", mode: "review" }));
const finishImplementation = () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Implemented." }));

for (const finishInFollowUp of [false, true]) {
    test(`CORE-VAL-9: a failed CI after task_completed in a managed execution segment starts the repair segment automatically (${finishInFollowUp ? "follow-up" : "approval"} turn)`, async (t) => {
        const { runtime, sessionId, faux, plan, segmentKinds } = await managedExecutionFixture(t);
        let repairPrompt = "";
        const finishRepair: FauxResponseFactory = (context) => {
            repairPrompt = JSON.stringify(context.messages);
            const progress = runtime.getSessionSnapshot(sessionId)?.workflowContext?.validationProgress;
            assert.equal(progress?.stage, "engineer_repair");
            assert.equal(progress.outcome, "running");
            assert.equal(progress.checks.ci, "failed");
            return fauxAssistantMessage(fauxToolCall("task_completed", { message: "Repaired the failed check." }));
        };
        const review = () => fauxAssistantMessage("Reviewer stopped without a verdict.");
        if (finishInFollowUp) {
            faux.setResponses([submitPlan, () => fauxAssistantMessage("I need more input before I finish.")]);
            assert.equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." })).ok, true);
            assert.deepEqual(segmentKinds(), ["planning", "execution"]);
            faux.setResponses([finishImplementation, finishRepair, review]);
        } else {
            faux.setResponses([submitPlan, finishImplementation, finishRepair, review]);
        }
        let checkFailed = false;
        let concurrentShell: ReturnType<typeof runtime.runLocalShellCommand> | undefined;
        const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === "tool_end" && event.toolCallId.startsWith("validation-ci-") && event.isError) {
                checkFailed = true;
            }
            if (checkFailed && !concurrentShell && event.type === "busy_changed" && !event.busy) {
                // Start a user shell operation in the gap after the failed check's operation settles.
                concurrentShell = runtime.runLocalShellCommand(sessionId, { command: "sleep 0.3", persist: false });
            }
        });
        try {
            const result = await runtime.promptUserTurn(sessionId, {
                initialRequest: finishInFollowUp ? "Please finish." : "Prepare the change.",
            });
            assert.equal(result.ok, true, JSON.stringify(result));
            assert(concurrentShell, "Expected a shell operation during the handoff");
        } finally {
            unsubscribe();
            await concurrentShell;
        }
        assert.deepEqual(segmentKinds(), ["planning", "execution", "validation_repair"]);
        assert.match(repairPrompt, /compilation failed/);
        assert.equal((await plan()).validationCounts?.ciRuns, 2);
    });
}

for (const blocked of [false, true]) {
    const scenario = blocked
        ? "CORE-VAL-11: a repair handoff that fails twice pauses with an explanation and Resume repair"
        : "CORE-VAL-10: a repair handoff that fails once retries and starts the repair";
    test(scenario, async (t) => {
        const { runtime, sessionId, faux, store, plan, segmentKinds } = await managedExecutionFixture(t);
        const append = store.appendSessionTranscriptSegment.bind(store);
        const generations: (string | undefined)[] = [];
        const fault = "Could not write the repair transcript.";
        t.mock.method(store, "appendSessionTranscriptSegment", async (options: Parameters<typeof append>[0]) => {
            if (options.kind === "validation_repair") {
                generations.push(readValidationCheckpoint(await plan())?.repair?.generation);
                if (generations.length <= (blocked ? 2 : 1)) throw new Error(fault);
            }
            return await append(options);
        });
        const statuses: string[] = [];
        t.after(
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "system_status") statuses.push(event.message);
            }),
        );
        faux.setResponses([
            submitPlan,
            finishImplementation,
            () => fauxAssistantMessage("How should I fix the check?"),
        ]);
        const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
        assert.equal(result.ok, true);
        assert.equal(result.restoreDraft, false);
        assert.equal(generations.length, 2);
        assert(generations[0]);
        assert.equal(generations[1], generations[0]);
        const repairStatuses = statuses.filter((message) => message.includes("Resume repair"));
        if (blocked) {
            assert.equal(repairStatuses.length, 1);
            assert(repairStatuses[0].includes(fault));
            assert(!statuses.some((message) => message.includes("could not send that message")));
            const saved = await plan();
            assert.equal(readValidationCheckpoint(saved)?.repair?.dispatched, undefined);
            assert.equal(saved.validationCounts?.ciRepairs ?? 0, 0);
            assert.deepEqual(segmentKinds(), ["planning", "execution"]);
            const paused = runtime.getSessionSnapshot(sessionId)?.workflowContext;
            assert.equal(paused?.validationProgress?.outcome, "paused");
            assert.equal(paused?.validationProgress.stage, "engineer_repair");
            assert(
                paused.progressFacts?.some(
                    (fact) => fact.kind === "validation_checkpoint" && fact.state === "awaiting_repair",
                ),
            );
            assert.equal(paused.canRecover, true);
            // The sidebar's Resume repair action calls runValidation with the saved Plan.
            await runtime.runValidation(sessionId, { planName: saved.name });
            assert.deepEqual(generations, [generations[0], generations[0], generations[0]]);
        } else {
            assert.deepEqual(repairStatuses, []);
        }
        assert.deepEqual(segmentKinds(), ["planning", "execution", "validation_repair"]);
        assert.equal((await plan()).validationCounts?.ciRepairs, 1);
    });
}

async function rejectedReview({ save }: Pick<Awaited<ReturnType<typeof fixture>>, "save">) {
    const pending = (await save()).hostRequest;
    assert.equal(pending?.kind, "reviewer");
    return {
        kind: "reviewer" as const,
        identity: pending.identity,
        outcome: { approved: false, feedback: "The implementation is missing the documented behavior." },
        coverage: [],
    };
}

test("a rejected review survives interruption before the validation status update", async (t) => {
    const { project, plan, plans, save } = await fixture(t);
    const rejection = await rejectedReview({ save });
    const controller = new AbortController();
    const metadataPath = join(project.path, "plans", plan.name, plan.id + ".json");
    // Abort as soon as the rejection is consumed, before validation can write another checkpoint.
    let interrupted = false;
    Object.defineProperty(controller.signal, "aborted", {
        get() {
            if (interrupted) return true;
            const saved: Plan = JSON.parse(readFileSync(metadataPath, "utf8"));
            if (readValidationCheckpoint(saved)?.response) {
                interrupted = true;
                controller.abort();
            }
            return interrupted;
        },
    });

    await assert.rejects(save(rejection, controller.signal), ValidationHostShutdown);
    const checkpoint = readValidationCheckpoint(await plans.get(plan.id));
    assert.equal(checkpoint?.step, "repair");
    assert.equal(checkpoint.rounds, 1);
    const resumed = await save(rejection);
    assert.equal(resumed.hostRequest?.kind, "repair");
    assert.equal(resumed.hostRequest.repairGeneration, checkpoint.repair?.generation);
    assert.equal((await plans.get(plan.id)).state.validation.status, "failed");
});

test("validation records the root completion before a command start can fail", async (t) => {
    const { project, plan, plans, ref } = await fixture(t);
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: project.root });
    t.after(() => hostedSession.dispose());
    let calls = 0;
    const runtime = {
        kind: "core" as const,
        session: { assertLive() {} },
        bindPorts: () => ({
            session: createValidationSessionPort(hostedSession),
            git: projectGit,
            localCI: {
                run() {
                    calls++;
                    return Promise.reject(new Error("The validation command could not start."));
                },
            },
        }),
    };
    const taskCompletionId = "accepted-root-tool-call";

    const initial = await runValidationAttempt({ ...ref, writer: undefined, taskCompletionId, runtime });
    assert.equal(initial.retainTaskCompletionClaim, true);
    assert.equal(readValidationCheckpoint(await plans.get(plan.id)), undefined);

    const paused = await runValidationAttempt({ ...ref, taskCompletionId, runtime });
    assert.equal(paused.kind, "paused");
    assert.equal(paused.retainTaskCompletionClaim, undefined);
    assert.equal(readValidationCheckpoint(await plans.get(plan.id))?.lastSettledOperationId, taskCompletionId);

    const replay = await runValidationAttempt({ ...ref, taskCompletionId, runtime });
    assert.equal(replay.recovery?.code, "task_completion_already_settled");
    assert.equal(calls, 1);
});

test("CORE-VAL-4: typed retry cannot authorize extra work", async (t) => {
    const { project, plan, plans, writer, save } = await fixture(t);
    await workflowValidationCommand.save(project.root, "printf 'compilation failed'; exit 1", "exact-project");
    let result = await save();
    for (let count = 0; count < 3; count++) {
        const request = result.hostRequest;
        assert.equal(request?.kind, "repair");
        result = await save({ kind: "task_completed", identity: request.identity, report: "Tried a repair." });
    }
    assert.equal(result.hostRequest?.kind, "decision");
    await plans.unlock(writer);
    const faux = fauxProvider({ provider: "retry-ci-repair", tokensPerSecond: 0 });
    const models = await getModelRuntime();
    models.registerNativeProvider(faux.provider);
    await models.setRuntimeApiKey("retry-ci-repair", "fixture-key");
    const settings = getSettingsManager(project.root);
    settings.setDefaultModelAndProvider("retry-ci-repair", faux.getModel().id);
    await settings.flush();
    const runtime = createInteractiveSessionRuntime();
    t.after(() => runtime.closeAllSessions());
    const { sessionId } = await runtime.createSession({ cwd: project.root });

    let choice: "canceled" | "continue" = "canceled";
    let menus = 0;
    runtime.setInteractionAdapter(sessionId, {
        requestInteraction(request) {
            assert.equal(request.type, "select");
            menus++;
            return choice === "continue" ? { outcome: "selected", value: "continue" } : { outcome: "canceled" };
        },
    });
    const paused = await runtime.runValidation(sessionId, { planName: plan.name });
    assert.equal(paused?.kind, "paused");
    assert.equal((await runtime.promptUserTurn(sessionId, { initialRequest: "retry" })).ok, true);
    assert.equal(menus, 2);
    assert.equal(faux.state.callCount, 0);
    const failed = await plans.get(plan.id);
    assert.equal(failed.state.status, "implemented");
    assert.equal(failed.state.validation.status, "failed");
    assert.equal(failed.validationCounts?.ciRuns, 4);
    assert.equal(failed.validationCounts?.ciRepairs, 3);

    let repairInput = "";
    faux.setResponses([
        (context) => {
            repairInput = JSON.stringify(context.messages);
            return fauxAssistantMessage("I need more information to repair the check.");
        },
    ]);
    choice = "continue";
    const selected = await runtime.runValidation(sessionId, { planName: plan.name });
    assert.match(repairInput, /compilation failed/, JSON.stringify(selected));
    assert.equal(readValidationCheckpoint(await plans.get(plan.id))?.step, "repair");
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRepairs, 4);
});

test("semantic repair opens one successor segment and pauses there without repeating the prompt", async (t) => {
    const { project, plan, plans, writer, save } = await fixture(t);
    const response = await rejectedReview({ save });
    assert.equal((await save(response)).hostRequest?.kind, "repair");
    const pending = readValidationCheckpoint(await plans.get(plan.id));
    assert.ok(pending?.repair?.generation);

    const faux = fauxProvider({ provider: "semantic-repair-segment", tokensPerSecond: 0 });
    const models = await getModelRuntime();
    models.registerNativeProvider(faux.provider);
    await models.setRuntimeApiKey("semantic-repair-segment", "fixture-key");
    const settings = getSettingsManager(project.root);
    settings.setDefaultModelAndProvider("semantic-repair-segment", faux.getModel().id);
    await settings.flush();
    faux.setResponses([fauxAssistantMessage("The repair is blocked. I need a reproduction.")]);

    const store = openLocalFileSessionStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore: store });
    t.after(async () => {
        await runtime.closeAllSessions();
        store.close();
    });
    // Leave the Plan available to the interactive Session after creating its saved repair.
    await plans.unlock(writer);
    const { sessionId } = await runtime.createSession({ cwd: project.root });
    const managed = runtime.getSessionSnapshot(sessionId)?.managed;
    assert.ok(managed);
    const result = await runtime.runValidation(sessionId, { planName: plan.name });
    assert.equal(result?.kind, "paused", JSON.stringify(result));
    assert.match(result?.reason ?? "", /Engineer has not reported completion/);
    assert.deepEqual(
        store.listSessionTranscriptSegments(managed.runwieldSessionId).map(({ kind }) => kind),
        ["planning", "semantic_repair"],
    );
    assert.equal(faux.state.callCount, 1);

    const resumed = await runtime.runValidation(sessionId, { planName: plan.name });
    assert.equal(resumed?.kind, "paused", JSON.stringify(resumed));
    assert.equal(faux.state.callCount, 1);
    assert.equal(store.listSessionTranscriptSegments(managed.runwieldSessionId).length, 2);

    faux.setResponses([
        fauxAssistantMessage(fauxToolCall("task_completed", { message: "The repair is complete." })),
        fauxAssistantMessage("Reviewer stopped without a verdict."),
    ]);
    const continued = await runtime.promptUserTurn(sessionId, { initialRequest: "Continue" });
    assert.equal(continued.ok, true, JSON.stringify(continued));
    const repaired = readValidationCheckpoint(await plans.get(plan.id));
    assert.equal(repaired?.repairCompletedOperationId, pending.repair.generation);
    assert.equal(repaired.step, "review");
    assert.equal(store.listSessionTranscriptSegments(managed.runwieldSessionId).length, 2);
});

test("a repair tool call made after a generation is superseded cannot advance validation", async (t) => {
    const { project, plan, plans, writer } = await fixture(t);
    await workflowValidationCommand.save(project.root, "false", "exact-project");
    await plans.unlock(writer);

    const faux = fauxProvider({ provider: "stale-repair-segment", tokensPerSecond: 0 });
    const models = await getModelRuntime();
    models.registerNativeProvider(faux.provider);
    await models.setRuntimeApiKey("stale-repair-segment", "fixture-key");
    const settings = getSettingsManager(project.root);
    settings.setDefaultModelAndProvider("stale-repair-segment", faux.getModel().id);
    await settings.flush();
    faux.setResponses([fauxAssistantMessage("Which change would you like?")]);
    const store = openLocalFileSessionStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore: store });
    t.after(async () => {
        await runtime.closeAllSessions();
        store.close();
    });
    const { sessionId } = await runtime.createSession({ cwd: project.root });
    assert.equal((await runtime.runValidation(sessionId, { planName: plan.name }))?.kind, "paused");
    const pending = readValidationCheckpoint(await plans.get(plan.id));
    assert(pending?.repair);
    assert.equal(runtime.getSessionSnapshot(sessionId)?.activeAgent, "reviewer-feedback-engineer");
    const generation = crypto.randomUUID();
    let toolResult = "";
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === "tool_end" && event.toolName === "task_completed") toolResult = JSON.stringify(event);
    });
    t.after(unsubscribe);
    faux.setResponses([
        async () => {
            const currentWriter = runtime.getRuntimeActiveExecutionWorkflow(sessionId)?.writer;
            assert(currentWriter);
            const current = await plans.checkWriter(currentWriter);
            await plans.saveValidationCheckpoint(
                currentWriter,
                JSON.stringify({
                    ...pending,
                    repair: { ...pending.repair, generation },
                    repairGeneration: generation,
                }),
                planRevision(current),
            );
            await plans.checkWriter(currentWriter);
            return fauxAssistantMessage(fauxToolCall("task_completed", { message: "My old repair is complete." }));
        },
        () => fauxAssistantMessage("The repair no longer has permission to continue."),
    ]);
    assert.equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Please finish the change." })).ok, true);
    assert.match(toolResult, /task_completed rejected: The saved repair no longer matches the Plan checkpoint/);
    const saved = readValidationCheckpoint(await plans.get(plan.id));
    assert.equal(saved?.step, "repair");
    assert.equal(saved.repair?.generation, generation);
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRepairs, 1);
    assert.equal(saved.repairCompletedOperationId, undefined);
    assert.equal(saved.lastSettledOperationId, pending.lastSettledOperationId);
    await assert.rejects(
        runtime.promptUserTurn(sessionId, { initialRequest: "What happened to the repair?" }),
        /no longer matches the Plan checkpoint/,
    );
    assert.equal(faux.state.callCount, 3);
});

test("a new Session can recover a failed check without the previous repair conversation", async (t) => {
    const { project, plan, plans, writer } = await fixture(t);
    await workflowValidationCommand.save(project.root, "false", "exact-project");
    await plans.unlock(writer);

    const faux = fauxProvider({ provider: "recover-failed-check", tokensPerSecond: 0 });
    const models = await getModelRuntime();
    models.registerNativeProvider(faux.provider);
    await models.setRuntimeApiKey("recover-failed-check", "fixture-key");
    const settings = getSettingsManager(project.root);
    settings.setDefaultModelAndProvider("recover-failed-check", faux.getModel().id);
    await settings.flush();
    const store = openLocalFileSessionStore();
    const runtime = createInteractiveSessionRuntime({ sessionStore: store });
    t.after(async () => {
        await runtime.closeAllSessions();
        store.close();
    });

    const first = await runtime.createSession({ cwd: project.root });
    const earlierReply = "Which behavior should I preserve?";
    faux.setResponses([fauxAssistantMessage(earlierReply)]);
    assert.equal((await runtime.runValidation(first.sessionId, { planName: plan.name }))?.kind, "paused");
    const pending = readValidationCheckpoint(await plans.get(plan.id));
    assert(pending?.repair?.sessionId);
    await runtime.closeSession(first.sessionId);

    const next = await runtime.createSession({ cwd: project.root });
    let repairInput = "";
    faux.setResponses([
        (context) => {
            repairInput = JSON.stringify(context.messages);
            return fauxAssistantMessage("I need more information to fix the failed check.");
        },
    ]);
    assert.equal((await runtime.runValidation(next.sessionId, { planName: plan.name }))?.kind, "paused");
    assert.match(repairInput, /RunWield validation found a problem/);
    assert(!repairInput.includes(earlierReply));
    const recovered = readValidationCheckpoint(await plans.get(plan.id));
    assert.equal(recovered?.step, "repair");
    assert.equal(recovered.repair?.sessionId, runtime.getSessionSnapshot(next.sessionId)?.managed?.runwieldSessionId);
    assert.notEqual(recovered.repair?.generation, pending.repair.generation);
    assert.equal((await plans.get(plan.id)).validationCounts?.ciRepairs, 1);
});
