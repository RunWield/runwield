import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import { writeRuntimeExecutableFixture } from "../../test-support/runtime-executable-fixture.ts";
import { modelPreferences } from "@runwield/pi-ai/model-presets";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { getModelRuntime } from "@runwield/pi-ai/models";
import { getSettingsManager, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { ValidationHostShutdown } from "@runwield/workflow/host-contract";
import { ValidationAttempt, readValidationCheckpoint } from "@runwield/workflow/validation-attempt";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { HostedSession, SessionHost } from "./host.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { RuntimeManagedOperations } from "./runtime/managed-operations.ts";
import { openLocalFileSessionStore } from "./persistence.ts";
import { createInteractiveSessionRuntime, InteractiveSessionRuntime } from "./services.ts";
import { NativeClaudeCliSession } from "./claude-cli/execution-session.ts";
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
    const sessionHost = new SessionHost();
    const runtime = new InteractiveSessionRuntime({
        sessionStore: store,
        sessionHost,
        ownerProcessKind: "test",
        ownerInstanceId: crypto.randomUUID(),
    });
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
        hosted: sessionHost.requireSession(sessionId),
        sessionId,
        root,
        savedId: managed.runwieldSessionId,
        faux,
        store,
        plans,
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

test("A repair superseded while the Session is busy cannot select a segment", async (t) => {
    const { runtime, sessionId, root, faux, plans, segmentKinds } = await managedExecutionFixture(t);
    const released = join(root, "handoff-ready");
    let checkFailed = false;
    let shell: ReturnType<typeof runtime.runLocalShellCommand> | undefined;
    let superseded = false;
    const awaitSettlement = RuntimeManagedOperations.prototype.awaitSettlement;
    t.mock.method(
        RuntimeManagedOperations.prototype,
        "awaitSettlement",
        async function (this: RuntimeManagedOperations, id: string) {
            if (id === sessionId && shell && !superseded) {
                const writer = runtime.getRuntimeActiveExecutionWorkflow(id)?.writer;
                assert(writer);
                const current = await plans.checkWriter(writer);
                const checkpoint = readValidationCheckpoint(current);
                assert(checkpoint?.repair);
                const generation = crypto.randomUUID();
                await plans.saveValidationCheckpoint(
                    writer,
                    JSON.stringify({
                        ...checkpoint,
                        repair: { ...checkpoint.repair, generation },
                        repairGeneration: generation,
                    }),
                    planRevision(current),
                );
                superseded = true;
                await writeFile(released, "");
            }
            await awaitSettlement.call(this, id);
        },
    );
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === "tool_end" && event.toolCallId.startsWith("validation-ci-") && event.isError)
            checkFailed = true;
        if (checkFailed && !shell && event.type === "busy_changed" && !event.busy) {
            shell = runtime.runLocalShellCommand(sessionId, {
                command: "for i in $(seq 1 100); do [ ! -f handoff-ready ] || exit 0; sleep 0.05; done; exit 1",
                persist: false,
            });
        }
    });
    try {
        faux.setResponses([submitPlan, finishImplementation]);
        assert.equal((await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." })).ok, true);
        assert.equal(superseded, true);
        assert.equal((await shell)?.ok, true);
        assert.deepEqual(segmentKinds(), ["planning", "execution"]);
    } finally {
        unsubscribe();
        await writeFile(released, "");
        await shell;
    }
});

for (const blocked of [false, true]) {
    const scenario = blocked
        ? "CORE-VAL-11: a repair handoff that fails twice pauses with an explanation and Resume repair"
        : "CORE-VAL-10: a repair handoff that fails once retries and starts the repair";
    test(scenario, async (t) => {
        const { runtime, sessionId, root, savedId, faux, store, plan, segmentKinds } = await managedExecutionFixture(t);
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
        const repairPrompts: string[] = [];
        faux.setResponses([
            submitPlan,
            finishImplementation,
            (context) => {
                repairPrompts.push(JSON.stringify(context.messages));
                return fauxAssistantMessage("How should I fix the check?");
            },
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
            const saved = await plan();
            assert.equal(readValidationCheckpoint(saved)?.repair?.dispatched, undefined);
            assert.equal(saved.validationCounts?.ciRepairs ?? 0, 0);
            assert.deepEqual(repairPrompts, []);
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
            await runtime.runValidation(sessionId, { planName: saved.name });
            assert.deepEqual(generations, [generations[0], generations[0], generations[0]]);
        } else {
            assert.deepEqual(repairStatuses, []);
        }
        assert.deepEqual(segmentKinds(), ["planning", "execution", "validation_repair"]);
        assert.equal((await plan()).validationCounts?.ciRepairs, 1);
        assert.equal(repairPrompts.length, 1);
        assert.match(repairPrompts[0], /compilation failed/);
        if (!blocked) {
            await runtime.closeSession(sessionId);
            const resumed = await runtime.resumeSession({ cwd: root });
            assert(resumed);
            assert.equal(runtime.getSessionSnapshot(resumed.sessionId)?.managed?.runwieldSessionId, savedId);
        }
    });
}

for (const failures of [1, 2]) {
    test(`${failures === 1 ? "CORE-VAL-10" : "CORE-VAL-11"}: a failed dispatch checkpoint preserves steering and only pauses after both attempts fail`, async (t) => {
        const { runtime, hosted, sessionId, faux, plan, segmentKinds } = await managedExecutionFixture(t);
        const steering = "Keep the original compiler flags.";
        const fault = "Temporary repair checkpoint failure";
        const save = ValidationAttempt.prototype.save;
        let failed = 0;
        t.mock.method(
            ValidationAttempt.prototype,
            "save",
            async function (this: ValidationAttempt, ...args: Parameters<typeof save>) {
                if (args[0].repair?.dispatched && failed < failures) {
                    failed++;
                    throw new Error(fault);
                }
                await save.apply(this, args);
            },
        );
        const pauses: string[] = [];
        let steeringResult: ReturnType<typeof runtime.steerSession> | undefined;
        t.after(
            runtime.subscribeSessionEvents(sessionId, (event) => {
                if (
                    event.type === "agent_changed" &&
                    event.agentName === "reviewer-feedback-engineer" &&
                    !steeringResult
                ) {
                    if (!hosted.isAgentTransitioning()) hosted.beginAgentTransition();
                    steeringResult = runtime.steerSession(sessionId, steering);
                }
                if (event.type === "system_status" && event.validationProgress?.outcome === "paused") {
                    pauses.push(event.message);
                }
            }),
        );
        const repairPrompts: string[] = [];
        faux.setResponses([
            submitPlan,
            finishImplementation,
            (context) => {
                repairPrompts.push(JSON.stringify(context.messages));
                return fauxAssistantMessage("I need more information.");
            },
        ]);
        const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(failed, failures);
        assert.equal((await steeringResult)?.queued, true);
        if (failures === 2) {
            assert.equal(pauses.length, 1, pauses.join("\n"));
            assert.match(pauses[0], /Temporary repair checkpoint failure/);
            assert.match(pauses[0], /Resume repair/);
            assert.equal((await plan()).validationCounts?.ciRepairs ?? 0, 0);
            assert.deepEqual(repairPrompts, []);
            await runtime.runValidation(sessionId, { planName: "feature" });
        } else {
            assert(
                pauses.every((message) => message.includes("has not reported completion")),
                pauses.join("\n"),
            );
        }
        assert.equal(repairPrompts.length, 1);
        assert.match(repairPrompts[0], /Keep the original compiler flags/);
        assert.equal((await plan()).validationCounts?.ciRepairs, 1);
        assert.deepEqual(segmentKinds(), ["planning", "execution", "validation_repair"]);
    });
}

async function installClaudeRepairFixture(root: string) {
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeRuntimeExecutableFixture(
        join(bin, "claude"),
        fileURLToPath(
            new URL(
                "../../test-support/integration/session/backends/claude-cli/testing/fake-claude-mcp-client.ts",
                import.meta.url,
            ),
        ),
    );
    const log = join(root, "claude-input.jsonl");
    await writeFile(log, "");
    modelPreferences.setCheckoutAgent(root, "reviewer-feedback-engineer", { model: "claude-cli/sonnet" });
    await getSettingsManager(root).flush();
    const restoreEnv = ["PATH", "RUNWIELD_CLAUDE_FIXTURE_LOG", "RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS"].map(
        (key) => [key, process.env[key]] as const,
    );
    process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
    process.env.RUNWIELD_CLAUDE_FIXTURE_LOG = log;
    return {
        log,
        restore: () => {
            for (const [key, value] of restoreEnv) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        },
    };
}

test("R4-14: a writer takeover during Claude repair startup blocks the prompt", async (t) => {
    const { runtime, hosted, sessionId, root, faux, plan, plans } = await managedExecutionFixture(t);
    await withProcessGlobalTestLock(async () => {
        const claude = await installClaudeRepairFixture(root);
        const steering = "Keep the compiler flags during repair.";
        let takeover: Awaited<ReturnType<typeof plans.lock>> | undefined;
        const runTurn = NativeClaudeCliSession.prototype.runTurn;
        t.mock.method(
            NativeClaudeCliSession.prototype,
            "runTurn",
            async function (this: NativeClaudeCliSession, ...args: Parameters<typeof runTurn>) {
                takeover = await plans.lock((await plan()).id, "another Session", () => Promise.resolve(true));
                return await runTurn.apply(this, args);
            },
        );
        const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type !== "agent_changed" || event.agentName !== "reviewer-feedback-engineer" || takeover) return;
            if (!hosted.isAgentTransitioning()) hosted.beginAgentTransition();
            hosted.queueAgentTransitionSteering(steering);
        });
        try {
            faux.setResponses([submitPlan, finishImplementation]);
            await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
            assert(takeover);
            await plans.checkWriter(takeover);
            assert.doesNotMatch(await readFile(claude.log, "utf8"), /compilation failed|Keep the compiler flags/);
            const branch = hosted.getRootSessionManager?.()?.getBranch?.();
            assert(branch);
            assert.doesNotMatch(
                JSON.stringify(branch.filter((entry) => entry.type === "message")),
                /compilation failed/,
            );
            assert.equal(hosted.listAgentTransitionSteering()[0]?.text, steering);
            assert.equal((await plan()).validationCounts?.ciRepairs ?? 0, 0);
        } finally {
            unsubscribe();
            if (takeover) await plans.unlock(takeover);
            claude.restore();
        }
    });
});

test("R4-15: completing an accepted Claude repair charges its saved prompt once after a failed checkpoint", async (t) => {
    const { runtime, sessionId, root, savedId, faux, plan, store } = await managedExecutionFixture(t);
    await withProcessGlobalTestLock(async () => {
        const claude = await installClaudeRepairFixture(root);
        const save = ValidationAttempt.prototype.save;
        let failed = false;
        t.mock.method(
            ValidationAttempt.prototype,
            "save",
            async function (this: ValidationAttempt, ...args: Parameters<typeof save>) {
                if (args[1]?.includes("ciRepairs") && !failed) {
                    failed = true;
                    throw new Error("Temporary repair checkpoint failure");
                }
                await save.apply(this, args);
            },
        );
        try {
            faux.setResponses([submitPlan, finishImplementation, () => fauxAssistantMessage("Review stopped.")]);
            await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
            assert(failed);
            assert.equal((await plan()).validationCounts?.ciRepairs ?? 0, 0);
            const segment = store.listSessionTranscriptSegments(savedId).at(-1);
            assert.equal(segment?.kind, "validation_repair");
            assert.match(await readFile(segment.transcriptPath, "utf8"), /compilation failed/);
            const calls = join(root, "claude-tool-calls.json");
            await writeFile(
                calls,
                JSON.stringify([
                    { name: "runwield_task_completed", arguments: { message: "Fixed the failed check." } },
                ]),
            );
            process.env.RUNWIELD_CLAUDE_FIXTURE_MCP_CALLS = calls;
            const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Finish the repair." });
            assert.equal(result.ok, true, JSON.stringify(result));
            const repaired = await plan();
            assert.equal(repaired.validationCounts?.ciRuns, 2);
            assert.equal(repaired.validationCounts?.ciRepairs, 1);
            assert.equal(readValidationCheckpoint(repaired)?.repair, undefined);
        } finally {
            claude.restore();
        }
    });
});

test("CORE-VAL-10: latest Session resume ignores an interrupted named repair rollover", async (t) => {
    const { runtime, sessionId, root, savedId, faux, segmentKinds } = await managedExecutionFixture(t);
    assert((await runtime.renameSession(sessionId, "Named Session")).ok);
    let checkFailed = false;
    t.after(
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === "tool_end" && event.toolCallId.startsWith("validation-ci-") && event.isError)
                checkFailed = true;
        }),
    );
    let failed = false;
    const append = SessionManager.prototype.appendSessionInfo;
    t.mock.method(
        SessionManager.prototype,
        "appendSessionInfo",
        function (this: SessionManager, ...args: Parameters<typeof append>) {
            if (checkFailed && !failed) {
                failed = true;
                throw new Error("Could not append the Session Name");
            }
            return append.apply(this, args);
        },
    );
    faux.setResponses([submitPlan, finishImplementation, () => fauxAssistantMessage("Please give more details.")]);
    const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert(failed);
    assert.deepEqual(segmentKinds(), ["planning", "execution", "validation_repair"]);
    await runtime.closeSession(sessionId);
    const resumed = await runtime.resumeSession({ cwd: root });
    assert(resumed);
    const snapshot = runtime.getSessionSnapshot(resumed.sessionId);
    assert.equal(snapshot?.managed?.runwieldSessionId, savedId);
    assert.equal(snapshot.name, "Named Session");
});

test("a repair submit keeps verified delivery when Session settlement fails", async (t) => {
    const { runtime, hosted, sessionId, root, faux, plans, plan } = await managedExecutionFixture(t);
    await workflowExecutionPreferences.update(root, "project", { key: "autoGenerateWorkRecords", enabled: false });
    setExactProjectCustomSetting("codereview", "none", root);
    let deliveryPublished = false;
    let pausedAfterDelivery = false;
    t.after(
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type !== "system_status") return;
            if (event.validationProgress?.deliveryReport) deliveryPublished = true;
            if (deliveryPublished && event.validationProgress?.outcome === "paused") pausedAfterDelivery = true;
        }),
    );
    let faultInjected = false;
    const leave = hosted.leaveActiveExecutionWorkflow.bind(hosted);
    t.mock.method(hosted, "leaveActiveExecutionWorkflow", async () => {
        await leave();
        if (deliveryPublished && !faultInjected) {
            faultInjected = true;
            throw new Error("Could not settle the delivered Session transcript");
        }
    });
    faux.setResponses([
        submitPlan,
        finishImplementation,
        () => fauxAssistantMessage(fauxToolCall("task_completed", { message: "Repaired the check." })),
    ]);
    const result = await runtime.promptUserTurn(sessionId, { initialRequest: "Prepare the change." });
    assert(faultInjected, JSON.stringify({ result, deliveryPublished }));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.restoreDraft, false);
    assert.equal(pausedAfterDelivery, false);
    assert(await plans.deliveryReport((await plan()).id));
});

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
