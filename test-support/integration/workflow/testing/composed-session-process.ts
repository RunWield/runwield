import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { projects } from "@runwield/projects";
import { ok, equal, rejects } from "node:assert/strict";
import { lstat, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { openFileSessionStore } from "../../../../src/shared/session/file-session-store.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes } from "@runwield/session-runtime/events";
import type { ActiveExecutionWorkflow } from "@runwield/workflow/state";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { workflowSegmentHandoffs } from "@runwield/workflow/segment-handoff";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { getModelRuntime } from "@runwield/pi-ai/models";
import {
    getSettingsManager,
    setCompactionKeepRecentTokens,
    setGlobalCompactionSetting,
} from "@runwield/pi-ai/settings";
import { git } from "../../../../src/shared/git-test-fixture.ts";

const [command, root, locator, argument, ...target] = process.argv.slice(2);
const checkoutUnavailable = "The selected Session's checkout is unavailable.";
const quote = (argument: string) => "'" + argument.replaceAll("'", "'\\''") + "'";
const store = openFileSessionStore();
const runtime = createSessionRuntime({ sessionStore: store, ownerProcessKind: "test" });
async function runShell(sessionId: string, marker: string) {
    const result = await runtime.runLocalShellCommand(sessionId, {
        command: "pwd -P && printf 'ran' > " + quote(marker),
    });
    ok(result.ok, JSON.stringify(result));
    equal(result.output.trim(), root);
}

async function refuseShell(sessionId: string, marker: string) {
    const events: string[] = [];
    const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
        if (event.type === RuntimeEventTypes.TOOL_START) events.push(event.type);
        if (event.type === RuntimeEventTypes.SYSTEM_STATUS && event.level === "error") events.push(event.message);
    });
    try {
        const result = await runtime.runLocalShellCommand(sessionId, {
            command: "printf 'ran' > " + quote(marker),
        });
        equal(result.ok, false);
        equal(result.error, "checkout_unavailable");
        equal(events.length, 1);
        equal(events[0], checkoutUnavailable);
    } finally {
        unsubscribe();
    }
    await rejects(lstat(marker), { code: "ENOENT" });
}

async function compactSavedSession(sessionId: string, transcriptPath: string) {
    const provider = "composed-session-faux";
    const faux = fauxProvider({ provider, tokensPerSecond: 0 });
    const modelRuntime = await getModelRuntime();
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey(provider, "fixture-key");
    await setGlobalCompactionSetting("enabled", false);
    await setCompactionKeepRecentTokens(64);
    const settings = getSettingsManager(root);
    settings.setDefaultModelAndProvider(provider, faux.getModel().id);
    await settings.flush();
    const summary = "Compacted delivered Session context.";
    faux.setResponses([
        fauxAssistantMessage("The delivery has been verified. ".repeat(30)),
        fauxAssistantMessage("The checkout may now be used for follow-up commands. ".repeat(30)),
        fauxAssistantMessage(summary),
        fauxAssistantMessage(summary),
    ]);
    for (const initialRequest of ["Summarize the delivery status.", "Summarize the checkout status."]) {
        const prompted = await runtime.promptUserTurn(sessionId, { initialRequest });
        ok(prompted.ok, JSON.stringify(prompted));
    }
    const compacted = await runtime.compactSession(sessionId);
    equal(compacted.error, undefined, JSON.stringify(compacted));
    ok(faux.state.callCount >= 3, "Manual compaction must call the model");
    const entries = SessionManager.open(transcriptPath).getBranch();
    const compaction = entries.findLastIndex((entry) => entry.type === "compaction" && entry.summary.includes(summary));
    ok(compaction >= 0, "The compaction result must be in the committed transcript");
    const clears = entries.flatMap((entry, index) =>
        entry.type === "custom" &&
        entry.customType === "runwield.execution_workflow" &&
        JSON.stringify(entry.data) === JSON.stringify({ version: 1, workflow: null })
            ? [index]
            : [],
    );
    ok(
        clears.some((index) => index < compaction) && clears.some((index) => index > compaction),
        "Managed compaction must append another committed execution clear",
    );
}

try {
    if (command === "create" || command === "create-handoff" || command === "create-ambiguous") {
        const project = store.ensureRuntimeProject({ root });
        const loaded = await runtime.createSession({ cwd: root });
        let runtimeSessionId = loaded.sessionId;
        ok(loaded.sessionManagerId);
        ok(
            (
                await runtime.runLocalShellCommand(loaded.sessionId, {
                    command: "printf 'Original delivery Session'",
                })
            ).ok,
        );
        const session = store.findSessionByLocator({
            projectId: project.projectId,
            piSessionId: loaded.sessionManagerId,
        });
        ok(session);
        const workflow: ActiveExecutionWorkflow | undefined = argument ? JSON.parse(argument) : undefined;
        const plan = await checkoutPlanDocuments.open(root).load("delivery");
        ok(plan?.attrs.planId);
        let continuation = { mode: "repair" } as import("@runwield/workflow/segment-handoff").SegmentHandoffPayload;
        if (workflow && command === "create-handoff") {
            const evidence = await loadPlanActionEvidence(root, plan.attrs.planId);
            ok(evidence.kind === "success", JSON.stringify(evidence));
            continuation = workflowSegmentHandoffs.prepareRepair({
                runwieldSessionId: session.runwieldSessionId,
                planId: plan.attrs.planId,
                planName: "delivery",
                approvedRevision: plan.revision,
                approvedStatus: "reviewed",
                approvedMarkdown: plan.markdown,
                preparedEvidence: evidence.evidence,
                activeWorkflow: workflow,
                executionOwner: "plan-engineer",
                semanticRound: 1,
                repairGeneration: crypto.randomUUID(),
                reviewLedger: [],
                diffText: "",
                findingsSection: "",
            });
        } else if (workflow) {
            ok(
                (
                    await runtime.setActiveExecutionWorkflow(loaded.sessionId, {
                        ...workflow,
                        triageMeta: { ...workflow.triageMeta, planId: undefined },
                    })
                ).ok,
            );
            await runtime.closeSession(loaded.sessionId);
            const reopened = await runtime.resumeSession({
                cwd: root,
                sessionId: session.piSessionId,
                sessionPath: session.transcriptPath,
            });
            ok(reopened);
            runtimeSessionId = reopened.sessionId;
        }
        await runtime.rollManagedSessionSegment(runtimeSessionId, {
            kind: "semantic_repair",
            transcriptCwd: locator,
            continuation,
        });
        await runtime.recordPlanAssociation(runtimeSessionId, {
            planId: plan.attrs.planId,
            planName: "delivery",
            purpose: command === "create-handoff" ? "recovery" : "execution",
        });
        if (command === "create-ambiguous") {
            const otherPlanId = crypto.randomUUID();
            ok(
                (
                    await runtime.recordPlanAssociation(runtimeSessionId, {
                        planId: otherPlanId,
                        planName: "other-delivery",
                        purpose: "execution",
                    })
                ).ok,
            );
        }
        await runtime.closeSession(runtimeSessionId);
        const segment = store.getCurrentSessionSegment(session.runwieldSessionId);
        ok(segment);
        const entries = SessionManager.open(segment.transcriptPath).getBranch();
        const workflows = entries.flatMap((entry) =>
            entry.type === "custom" && entry.customType === "runwield.execution_workflow" ? [entry.data] : [],
        );
        equal(workflows.length, 1);
        equal(JSON.stringify(workflows[0]), JSON.stringify({ version: 1, workflow: null }));
        console.log(
            JSON.stringify({
                path: segment.transcriptPath,
                predecessorPath: session.transcriptPath,
                sessionId: session.runwieldSessionId,
                projectId: session.projectId,
            }),
        );
    } else {
        const project = store.ensureRuntimeProject({ root });
        const session = store.findSessionByLocator({ transcriptPath: locator, projectId: project.projectId });
        ok(session, "Saved Session locator must resolve after Project rename");
        if (command === "resume") {
            equal((await projects.checkout.admit(root)).kind, "existing");
            const loaded = await runtime.resumeSession({
                cwd: root,
                sessionId: session.piSessionId,
                sessionPath: locator,
            });
            equal(
                loaded.cwd,
                root,
                JSON.stringify({
                    plan: (await checkoutPlanDocuments.open(root).load("delivery"))?.attrs,
                    associations: store.listSessionPlanAssociations(session.runwieldSessionId),
                    projectRoot: store.requireSessionProjectRoot(session.projectId),
                }),
            );
            ok((await runtime.renameSession(loaded.sessionId, "Continued after delivery")).ok);
            await runtime.closeSession(loaded.sessionId);
            console.log(
                JSON.stringify({
                    sessionId: session.runwieldSessionId,
                    projectId: session.projectId,
                    cwd: loaded.cwd,
                    historicalCwd: store.getCurrentSessionSegment(session.runwieldSessionId)?.transcriptCwd,
                }),
            );
        } else {
            const loaded = await runtime
                .resumeSession({
                    cwd: root,
                    sessionId: session.piSessionId,
                    sessionPath: locator,
                })
                .catch((error) => {
                    if (command === "reject" && error instanceof Error && error.message === checkoutUnavailable) {
                        return null;
                    }
                    throw error;
                });
            const identity = { sessionId: session.runwieldSessionId, projectId: session.projectId };
            if (command === "shell" || command === "shell-compact" || command === "shell-live-rewind") {
                ok(loaded);
                ok(argument);
                equal(loaded.cwd, root);
                await runShell(loaded.sessionId, argument);
                if (command === "shell-compact") {
                    await compactSavedSession(loaded.sessionId, locator);
                } else if (command === "shell-live-rewind") {
                    const [remote, targetRef, publishedHead, originalHead] = target;
                    ok(remote && targetRef && publishedHead && originalHead);
                    equal(await readFile(argument, "utf8"), "ran");
                    await rm(argument);
                    await git(remote, ["update-ref", targetRef, originalHead, publishedHead]);
                    try {
                        await refuseShell(loaded.sessionId, argument);
                    } finally {
                        await git(remote, ["update-ref", targetRef, publishedHead, originalHead]);
                    }
                    await runShell(loaded.sessionId, argument);
                }
                console.log(JSON.stringify(identity));
            } else if (command === "reject") {
                ok(argument);
                if (loaded) await refuseShell(loaded.sessionId, argument);
                else await rejects(lstat(argument), { code: "ENOENT" });
                console.log(JSON.stringify(identity));
            } else if (command === "contend") {
                ok(loaded);
                const result = await runtime.renameSession(loaded.sessionId, "Competing writer");
                ok(!result.ok, "Second writer acquired");
                equal(result.error, "managed_operation_in_progress");
                const contention = result.error;
                console.log(
                    JSON.stringify({ sessionId: session.runwieldSessionId, projectId: session.projectId, contention }),
                );
            } else {
                ok(loaded);
                // Hold a real Runtime operation at an external HTTP boundary until the parent releases it.
                const server = createServer((_request, response) => {
                    process.stdin.once("data", () => response.end("released"));
                    process.stdin.resume();
                    console.log("held");
                });
                await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
                try {
                    const address = server.address();
                    ok(address && typeof address !== "string");
                    const executable = `'${process.execPath.replaceAll("'", "'\\''")}'`;
                    const result = await runtime.runLocalShellCommand(loaded.sessionId, {
                        command: `pwd -P && ${executable} -e 'await fetch("http://127.0.0.1:${address.port}")'`,
                    });
                    ok(result.ok, JSON.stringify(result));
                    equal(result.output.trim(), root);
                } finally {
                    server.close();
                    process.stdin.pause();
                }
            }
        }
    }
} finally {
    await runtime.closeAllSessions();
    store.close();
}
