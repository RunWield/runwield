import type { ValidationCheckResults } from "@runwield/workflow/state";
import { toolRegistry } from "@runwield/tools";
import { openPlanStore, type PlanStatus } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { writeSavedTuiPlan } from "./testing/saved-plan-fixture.ts";
import { createUiApiFixture } from "./ui-api-test-fixture.ts";
import { withSessionViewFixture, type SessionViewFixture } from "./testing/session-view-fixture.ts";
import { test } from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { RuntimeEventTypes, type SessionRuntimeEvent } from "@runwield/session-runtime/events";
import { presentTutorialEvent, restoreVerifiedTutorialRecap } from "./tutorial-guidance.ts";
import { setCustomSetting } from "@runwield/pi-ai/settings";

function tutorialView(messages: string[]) {
    const view = createUiApiFixture();
    const append = view.uiAPI.appendSystemMessage.bind(view.uiAPI);
    view.uiAPI.appendSystemMessage = (text, error, header) => {
        messages.push(`${header || ""}: ${text}`);
        return append(text, error, header);
    };
    const prompt = view.uiAPI.promptSelect.bind(view.uiAPI);
    view.uiAPI.promptSelect = (...args) => {
        const result = prompt(...args);
        view.terminal.pressEnter();
        return result;
    };
    return view;
}

async function startTutorial(fixture: SessionViewFixture) {
    await fixture.runtime.promptUserTurn(fixture.sessionId, {
        initialRequest: "Start tutorial",
        agentName: "planner",
        initialTutorialContext: {
            version: 1,
            guidanceEnabled: true,
            shownExplanationIds: ["choose-improvement", "implementation", "ai-review"],
            recapShown: false,
            planId: null,
        },
    });
}

const CHECKS: ValidationCheckResults = {
    ci: "passed",
    semanticReview: "passed",
    humanReview: "skipped",
    merge: "passed",
};

test("tutorial verified recap requires exact verified status", async () => {
    await withRuntimeCommandFixture("tutorial-manual-status-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Choose a small change.");
        for (const status of [
            "implemented",
            "user_verified",
            "closed_without_verification",
        ] as const satisfies PlanStatus[]) {
            const planName = `${status}-plan`;
            const { id: planId } = await writeSavedTuiPlan(projectRoot, planName, `# ${planName}\n`, status);

            const runtime = createSessionRuntime();
            const created = await runtime.createSession({ cwd: projectRoot });
            const messages: string[] = [];
            try {
                await runtime.promptUserTurn(created.sessionId, {
                    initialRequest: "Start tutorial",
                    initialImages: [],
                    agentName: "planner",
                    initialTutorialContext: {
                        version: 1,
                        guidanceEnabled: true,
                        shownExplanationIds: ["choose-improvement"],
                        recapShown: false,
                        planId: null,
                    },
                });
                await runtime.recordPlanAssociation(created.sessionId, {
                    planId,
                    planName,
                    purpose: "planning",
                });
                await runtime.updateTutorialContext(created.sessionId, { planId });
                const view = tutorialView(messages);
                try {
                    await presentTutorialEvent({
                        runtime,
                        sessionId: created.sessionId,
                        uiAPI: view.uiAPI,
                        event: { type: RuntimeEventTypes.BUSY_CHANGED, busy: false } as SessionRuntimeEvent,
                    });
                } finally {
                    view.close();
                }
                assertEquals(messages, [], `${status} must not produce a verified recap`);
                assertEquals(runtime.getSessionSnapshot(created.sessionId)?.tutorialContext?.recapShown, false);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        }
    });
});

test("tutorial guidance persists deduplication and requires an associated Plan for verified recap", async () => {
    await withRuntimeCommandFixture("tutorial-guidance-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Choose a small change.");
        const runtime = createSessionRuntime();
        const created = await runtime.createSession({ cwd: projectRoot });
        const sessionId = created.sessionId;
        const messages: string[] = [];
        const view = tutorialView(messages);
        const uiAPI = view.uiAPI;
        try {
            await runtime.promptUserTurn(sessionId, {
                initialRequest: "Start tutorial",
                initialImages: [],
                agentName: "planner",
                initialTutorialContext: {
                    version: 1,
                    guidanceEnabled: true,
                    shownExplanationIds: ["choose-improvement"],
                    recapShown: false,
                    planId: null,
                },
            });
            const reviewEvent = {
                type: RuntimeEventTypes.INTERACTION_REQUESTED,
                interactionType: "plan_review",
            } as SessionRuntimeEvent;
            await presentTutorialEvent({ runtime, sessionId, uiAPI, event: reviewEvent });
            await presentTutorialEvent({ runtime, sessionId, uiAPI, event: reviewEvent });
            assertEquals(messages.length, 1);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.tutorialContext?.shownExplanationIds, [
                "choose-improvement",
                "plan-review",
            ]);

            const verifiedEvent = {
                type: RuntimeEventTypes.SYSTEM_STATUS,
                validationProgress: { stage: "terminal", outcome: "verified", checks: CHECKS },
            } as SessionRuntimeEvent;
            await presentTutorialEvent({ runtime, sessionId, uiAPI, event: verifiedEvent });
            assertEquals(messages.length, 1, "verified recap needs committed Plan identity");

            assertEquals(
                (
                    await runtime.recordPlanAssociation(sessionId, {
                        planId: "plan-1",
                        planName: "small-change",
                        purpose: "planning",
                    })
                ).ok,
                true,
            );
            assertEquals((await runtime.updateTutorialContext(sessionId, { planId: "plan-1" })).ok, true);
            await presentTutorialEvent({ runtime, sessionId, uiAPI, event: verifiedEvent });

            assertEquals(messages.length, 1, "an association alone does not prove the active workflow was published");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.tutorialContext?.recapShown, false);
        } finally {
            view.close();
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

test("completed tutorial recap restores after reload without changing saved progress and requires current proof", async () => {
    await withRuntimeCommandFixture("tutorial-recap-reload-", async ({ projectRoot, setModelResponse }) => {
        setModelResponse("Choose a small change.");
        const runtime = createSessionRuntime();
        const restarted = createSessionRuntime();
        const planName = "tutorial-change";
        const { id: planId } = await writeSavedTuiPlan(
            projectRoot,
            planName,
            "# Delivered tutorial change\n",
            "verified",
        );
        const { plans, workRecords } = openPlanStore(await projects.open(projectRoot));
        const record = await workRecords.write({ name: "tutorial outcome", body: "# Outcome", planIds: [planId] });
        const messages: string[] = [];
        const view = tutorialView(messages);
        const uiAPI = view.uiAPI;
        try {
            const created = await runtime.createSession({ cwd: projectRoot });
            await runtime.promptUserTurn(created.sessionId, {
                initialRequest: "Start tutorial",
                agentName: "planner",
                initialTutorialContext: {
                    version: 1,
                    guidanceEnabled: true,
                    shownExplanationIds: ["choose-improvement"],
                    recapShown: false,
                    planId: null,
                },
            });
            await runtime.recordPlanAssociation(created.sessionId, { planId, planName, purpose: "execution" });
            await runtime.updateTutorialContext(created.sessionId, { planId });
            const idle = { type: RuntimeEventTypes.BUSY_CHANGED, busy: false } as SessionRuntimeEvent;
            await presentTutorialEvent({ runtime, sessionId: created.sessionId, uiAPI, event: idle });
            assertEquals(messages.length, 1);
            const saved = runtime.getSessionSnapshot(created.sessionId);
            assertEquals(saved?.tutorialContext?.recapShown, true);
            const savedContext = structuredClone(saved?.tutorialContext);
            const savedGeneration = saved?.managed?.generation;
            const managed = saved?.managed;
            await runtime.closeAllSessionsWhenIdle();
            const loaded = await restarted.resumeSession({
                cwd: projectRoot,
                sessionId: managed?.runwieldSessionId || "",
            });
            messages.length = 0;
            await restarted.replaySession(loaded.sessionId);
            await restoreVerifiedTutorialRecap({ runtime: restarted, sessionId: loaded.sessionId, uiAPI });
            assertEquals(messages.length, 1);
            assertStringIncludes(messages[0], "Tutorial complete");
            assertStringIncludes(messages[0], "Plan:");
            assertStringIncludes(messages[0], `tutorial-change (wld load-plan ${planId})`);
            assertStringIncludes(messages[0], `tutorial outcome (wld wr read ${record.id})`);
            await presentTutorialEvent({ runtime: restarted, sessionId: loaded.sessionId, uiAPI, event: idle });
            assertEquals(messages.length, 1, "Ordinary idle events must not repeat the restored recap.");
            const restored = restarted.getSessionSnapshot(loaded.sessionId);
            assertEquals(restored?.tutorialContext, savedContext);
            assertEquals(restored?.managed?.generation, savedGeneration);

            await plans.delete(planId);
            const replacement = await writeSavedTuiPlan(projectRoot, planName, "# An unrelated draft\n");
            const legacyDirectory = join(projectRoot, "docs", "plans");
            const legacyPath = join(legacyDirectory, `${planName}.md`);
            const strayMarkdown = "---\nstatus: verified\n---\n# An unrelated checkout file\n";
            await mkdir(legacyDirectory, { recursive: true });
            await writeFile(legacyPath, strayMarkdown);
            messages.length = 0;
            await restarted.replaySession(loaded.sessionId);
            for (let repeat = 0; repeat < 2; repeat++) {
                await restoreVerifiedTutorialRecap({ runtime: restarted, sessionId: loaded.sessionId, uiAPI });
                assertEquals(messages, []);
            }
            assertEquals(restarted.getSessionSnapshot(loaded.sessionId)?.tutorialContext, savedContext);
            assertEquals(await readFile(legacyPath, "utf8"), strayMarkdown);
            assertEquals(
                (await plans.list()).map(({ id }) => id),
                [replacement.id],
            );
            assertEquals((await plans.get(replacement.id)).body, replacement.body);
            assertEquals((await plans.get(replacement.id)).state.status, "draft");
        } finally {
            view.close();
            await runtime.closeAllSessionsWhenIdle();
            await restarted.closeAllSessionsWhenIdle();
        }
    });
});

test("verified tutorial recap links a registered QA artifact from its real Session", async () => {
    await withSessionViewFixture(async (fixture) => {
        const { projectRoot, runtime, sessionId, store } = fixture;
        await startTutorial(fixture);
        const planName = "verified-plan";
        const { id: planId } = await writeSavedTuiPlan(projectRoot, planName, "# Verified Plan\n", "verified");
        await runtime.recordPlanAssociation(sessionId, { planId, planName, purpose: "execution" });
        await runtime.updateTutorialContext(sessionId, { planId });
        const managed = runtime.getSessionSnapshot(sessionId)?.managed;
        if (!managed) throw new Error("Missing managed tutorial Session");
        const proof = store.acquireSessionActivation({
            runwieldSessionId: managed.runwieldSessionId,
            projectId: managed.projectId,
            ownerInstanceId: "tutorial-artifacts",
            ownerProcessKind: "test",
        });
        try {
            store.registerSessionArtifact(proof, {
                kind: "report",
                path: "docs/reports/manual-qa.md",
                title: "Manual QA report",
                registeredBy: "Engineer",
            });
        } finally {
            store.releaseUnchangedActivation(proof);
        }
        await runtime.synchronizeManagedSession(sessionId);
        const view = createUiApiFixture();
        try {
            await presentTutorialEvent({
                runtime,
                sessionId,
                uiAPI: view.uiAPI,
                event: {
                    type: RuntimeEventTypes.BUSY_CHANGED,
                    busy: false,
                    sessionId,
                    timestamp: new Date().toISOString(),
                },
            });
            assertStringIncludes(view.allText(), "Review/QA Artifact: docs/reports/manual-qa.md");
            assertEquals(runtime.getSessionSnapshot(sessionId)?.tutorialContext?.recapShown, true);
        } finally {
            view.close();
        }
    });
});

test("tutorial does not label repeated implementation as AI repair and discloses placeholder checks", async () => {
    await withSessionViewFixture(async (fixture) => {
        const { projectRoot, runtime, sessionId } = fixture;
        await startTutorial(fixture);
        await runtime.recordPlanAssociation(sessionId, { planId: "plan-1", planName: "plan", purpose: "recovery" });
        await runtime.updateTutorialContext(sessionId, { planId: "plan-1" });
        await setCustomSetting(
            "verification_command",
            toolRegistry.get("init_save_verification_command").placeholder,
            "project",
            projectRoot,
        );
        const view = createUiApiFixture();
        try {
            await presentTutorialEvent({
                runtime,
                sessionId,
                uiAPI: view.uiAPI,
                event: {
                    type: RuntimeEventTypes.AGENT_CHANGED,
                    messageId: "repair-agent",
                    sessionId,
                    timestamp: new Date().toISOString(),
                    agentName: "plan-engineer",
                    rootHandoff: true,
                },
            });
            assertEquals(view.allText().trim(), "");
            assertEquals(
                runtime.getSessionSnapshot(sessionId)?.tutorialContext?.shownExplanationIds.includes("ai-repair"),
                false,
            );
            await presentTutorialEvent({
                runtime,
                sessionId,
                uiAPI: view.uiAPI,
                event: {
                    type: RuntimeEventTypes.SYSTEM_STATUS,
                    messageId: "project-checks",
                    sessionId,
                    timestamp: new Date().toISOString(),
                    message: "Checking project",
                    level: "info",
                    validationProgress: {
                        kind: "workflow",
                        stage: "ci",
                        outcome: "running",
                        cycle: 1,
                        maxCycles: 3,
                        totalCycle: 1,
                        checks: CHECKS,
                    },
                },
            });
            assertStringIncludes(view.allText(), "placeholder command, not real test coverage");
            assertEquals(
                runtime.getSessionSnapshot(sessionId)?.tutorialContext?.shownExplanationIds.includes("project-checks"),
                true,
            );
        } finally {
            view.close();
        }
    });
});
