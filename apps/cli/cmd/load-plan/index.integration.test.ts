import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanPublication } from "@runwield/plans/checkout-publication";
import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import type { ValidationHostResume } from "@runwield/workflow/host-contract";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { coverage } from "../../../../test-support/integration/workflow/testing/validation-host-fixture.ts";
import {
    create as createPlanPackageFixture,
    packageFixture,
} from "../../../../test-support/integration/plans/testing/plan-package-fixture.ts";
import {
    legacyPlanFixturePath,
    recordPlanEvent,
    seedPlanState,
    seedPlan,
    seedPlanController,
} from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import { runHostedEpicIntegrationGate } from "@runwield/session-runtime/epic-gate";
import { reconcileEpicDelivery } from "@runwield/workflow/epic-integration";
import {
    gateSession,
    PASSING_CHECKS,
    scriptedChecks,
    scriptedReviewer,
    type ReviewerCall,
} from "../../../../test-support/integration/workflow/epic-integration-test-fixture.ts";
import {
    importCanonicalPlanFixture,
    withRetainedPlanFixture,
} from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";

import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { bashFixtureExecutable } from "../../../../scripts/bash-fixture.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    readdir as fsReaddir,
    readFile as fsReadFile,
    readlink as fsReadlink,
    realpath as fsRealpath,
    rename as fsRename,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import {
    assertEquals,
    assertExists,
    assertRejects,
    assertStringIncludes,
} from "../../../../test-support/assertions.ts";
import { join } from "node:path";
import {
    fauxAssistantMessage,
    type FauxResponseFactory,
    fauxText,
    fauxToolCall,
    getCurrentSystemPrompt,
    type TranscriptContext,
} from "@earendil-works/pi-ai";

import { plans } from "@runwield/plans";
import { projects } from "@runwield/projects";
import { parsePlanFrontMatter, type PlanFrontMatterInput } from "@runwield/plans/format";

import {
    createInteractiveSessionRuntime as createSessionRuntime,
    type InteractiveSessionRuntime as SessionRuntime,
} from "@runwield/session-runtime/services";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { createPlanSessionSurface } from "./plan-session-surface.ts";
import { discardWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import {
    addEntry,
    findById,
    listEntries,
    pruneEntry,
    removeEntry,
    updateEntry,
} from "@runwield/project-runtime/test-fixtures";
import { setCustomSetting, setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { executePlanAction } from "@runwield/workflow/plan-actions";
import { loadPlanActionEvidence } from "@runwield/plans/workflow-observations";
import { importPlans } from "@runwield/plans/plan-import";
import { checkoutPlanAccess, PlanAccessMismatchError } from "@runwield/plans/checkout-access";
import { checkoutPlanApproval, checkoutPlanReview } from "@runwield/plans/checkout-plan-review";

import { defineCommittedGitFixture } from "../../../../test-support/git-test-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { createTestWorktreeAttempt } from "../../../../test-support/integration/project-runtime/testing/worktree-test-helpers.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { putPlanOnHold } from "./plan-hold.ts";
import { checkoutPlanLifecycle } from "@runwield/plans/project-lifecycle";
import {
    preparePlanReviewVersion,
    prepareSequenceReviewPresentation,
    prepareSequenceReviewVersion,
} from "@runwield/plans/retained-plan-review";
import { openProjectPlanStore } from "@runwield/plans/store";
import { runLoadPlanCommand } from "./index.ts";
import { getLoadPlanCompletions } from "./getArgumentCompletions.ts";
import { agentRegistry } from "@runwield/agents";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import type { EditorAPI, SelectOption, UiAPI } from "../../../tui/api.ts";

interface LoadPlanUiFixture {
    editor: EditorAPI;
    messages: string[];
    promptOptions: SelectOption[][];
    prompts: string[];
    uiAPI: UiAPI;
}

const recoverableArchiveFixture = defineCommittedGitFixture({ ".gitignore": ".wld/\n" });

function makeUi(selections: Array<string | null>, textInputs: Array<string | null> = []): LoadPlanUiFixture {
    const pendingSelections = [...selections];
    const pendingTextInputs = [...textInputs];
    const messages: string[] = [];
    const promptOptions: SelectOption[][] = [];
    const prompts: string[] = [];
    const editor: EditorAPI = {
        disableSubmit: true,
        setText: () => {},
        setAutocompleteProvider: () => {},
        handleInput: () => {},
    };
    const uiAPI: UiAPI = {
        abortActivePrompt: () => {},
        appendSystemMessage: (message) => messages.push(message),
        appendAgentMessageStart: () => ({ appendText: () => {} }),
        requestRender: () => {},
        promptSelect: (title: string, options: SelectOption[]) => {
            prompts.push(title);
            promptOptions.push(options);
            const selection = pendingSelections.shift() ?? null;
            if (selection && !options.some((option) => option.value === selection)) {
                throw new Error(`Fixture selection was not offered for "${title}": ${selection}`);
            }
            return Promise.resolve(selection);
        },
        promptText: () => Promise.resolve(pendingTextInputs.shift() ?? null),
        showModelSelector: () => {},
    };
    return { editor, messages, promptOptions, prompts, uiAPI };
}

async function waitForArchive(ui: LoadPlanUiFixture): Promise<void> {
    for (let attempt = 0; attempt < 1500; attempt++) {
        const failure = ui.messages.find((message) => message.startsWith("Archive failed for"));
        if (failure) throw new Error(failure);
        if (ui.messages.some((message) => message.startsWith("Archived"))) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("Background archive did not finish");
}

async function createRuntime(
    projectRoot: string,
    agentName = "router",
): Promise<{ runtime: SessionRuntime; sessionId: string }> {
    const runtime = createSessionRuntime();
    const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName });
    return { runtime, sessionId };
}

async function writePlan(
    projectRoot: string,
    planName: string,
    attrs: PlanFrontMatterInput,
    body = `# ${planName}`,
): Promise<void> {
    await seedPlan(projectRoot, planName, body, {
        classification: "PLANNED_CHANGE",
        complexity: "LOW",
        summary: `Fixture ${planName}`,
        affectedPaths: [],
        ...attrs,
    });
}

async function git(projectRoot: string, args: string[]): Promise<string> {
    const result = await captureForegroundProcess("git", { cwd: projectRoot, args });
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
}

async function prepareImplementedFollowUpPlan(
    projectRoot: string,
    executionAgent = "engineer",
): Promise<{ planName: string; worktreePath: string; worktreeBranch: string }> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "tests@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
    await writePlan(projectRoot, "follow-up", {
        status: "implemented",
        executionAgent,
        executionMode: "worktree",
        planId: "follow-up-plan",
    });
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "fixture baseline"]);
    const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
    const baseCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
    const worktreePath = `${projectRoot}-follow-up-worktree`;
    const branch = `rw/follow-up-${executionAgent}`;
    await git(projectRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
    const plan = await checkoutPlanDocuments.open(projectRoot).load("follow-up");
    if (!plan) throw new Error("follow-up Plan fixture disappeared");
    await seedPlanState(
        projectRoot,
        "follow-up",
        {
            executionBaselineTree: baselineTree,
            worktreeId: "follow-up-worktree",
            worktreePath,
            worktreeBranch: branch,
            worktreeBaseBranch: "main",
            worktreeStatus: "completed",
        },
        plan.attrs,
        { expectedRevision: plan.revision },
    );
    await addEntry(projectRoot, {
        id: "follow-up-worktree",
        planName: "follow-up",
        planId: "follow-up-plan",
        path: worktreePath,
        branch,
        baseBranch: "main",
        baseRef: "main",
        baseCommit,
        baseTree: baselineTree,
        executionBaselineTree: baselineTree,
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
    });
    return { planName: "follow-up", worktreePath, worktreeBranch: branch };
}

async function prepareImportedFollowUpPlan(projectRoot: string) {
    const fixture = await withRetainedPlanFixture(projectRoot, () => prepareImplementedFollowUpPlan(projectRoot));
    const source = legacyPlanFixturePath(projectRoot, fixture.planName);
    assertEquals((await importCanonicalPlanFixture(projectRoot, source)).kind, "committed");
    await fsRm(source);
    await fsRm(legacyPlanFixturePath(fixture.worktreePath, fixture.planName));
    await git(fixture.worktreePath, ["add", "-u"]);
    await git(fixture.worktreePath, ["commit", "-m", "Remove the checkout Plan"]);
    return fixture;
}

async function prepareValidatedPublicationPlan(
    projectRoot: string,
    planName = "published-session-context",
    attrs: PlanFrontMatterInput = {},
    beforeBaselineCommit?: () => Promise<void>,
): Promise<{ planName: string; worktreePath: string; worktreeBranch: string; worktreeId: string }> {
    await git(projectRoot, ["init", "-b", "main"]);
    await git(projectRoot, ["config", "user.email", "tests@example.com"]);
    await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
    await writePlan(projectRoot, planName, {
        status: "reviewed",
        executionAgent: "engineer",
        executionMode: "worktree",
        humanReviewMode: "none",
        planId: `${planName}-plan`,
        ...attrs,
    });
    await beforeBaselineCommit?.();
    await git(projectRoot, ["add", "."]);
    await git(projectRoot, ["commit", "-m", "fixture baseline"]);
    const baselineTree = await git(projectRoot, ["rev-parse", "HEAD^{tree}"]);
    const worktree = await createTestWorktreeAttempt({
        projectRoot,
        planName,
        planId: `${planName}-plan`,
        attemptId: `${planName.replaceAll("/", "-")}-attempt`,
    });
    const worktreePlan = await checkoutPlanDocuments.open(worktree.path).load(planName);
    if (!worktreePlan) throw new Error("worktree Plan fixture disappeared");
    await seedPlan(
        worktree.path,
        planName,
        worktreePlan.markdown || worktreePlan.body || `# ${planName}`,
        {
            ...worktreePlan.attrs,
            status: "reviewed",
            executionAgent: "engineer",
            executionMode: "worktree",
            humanReviewMode: "none",
            planId: `${planName}-plan`,
            executionBaselineTree: baselineTree,
            worktreeId: worktree.id,
            worktreePath: worktree.path,
            worktreeBranch: worktree.branch,
            worktreeBaseBranch: "main",
            ...attrs,
        },
        { expectedRevision: worktreePlan.revision },
    );
    await fsWriteFile(`${worktree.path}/published-marker.txt`, "from worktree\n");
    return { planName, worktreePath: worktree.path, worktreeBranch: worktree.branch, worktreeId: worktree.id };
}

async function pathExists(path: string): Promise<boolean> {
    try {
        await fsStat(path);
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

async function assertImplementedFollowUpRebindsFromAgent(initialAgentName: string): Promise<void> {
    await withRuntimeCommandFixture(
        `runwield-load-plan-follow-up-${initialAgentName}-`,
        async ({ projectRoot, setModelResponseFactory }) => {
            const fixture = await prepareImportedFollowUpPlan(projectRoot);
            const { runtime, sessionId } = await createRuntime(projectRoot, initialAgentName);
            const ui = makeUi(["follow_up"]);
            let replacementId = "";
            const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "session_replaced") replacementId = event.newSessionId;
            });
            let modelCalls = 0;
            let systemPrompt = "";
            setModelResponseFactory((context: TranscriptContext) => {
                modelCalls++;
                systemPrompt = getCurrentSystemPrompt(context.messages);
                return fauxAssistantMessage(fauxText("Follow-up response."));
            });
            try {
                await runLoadPlanCommand([fixture.planName], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });

                const rebound = runtime.getSessionSnapshot(sessionId);
                assertEquals(replacementId, sessionId);
                assertEquals(rebound?.activeAgent, "plan-engineer");
                assertEquals(rebound?.activeExecutionWorkflow?.planName, fixture.planName);
                assertEquals(rebound?.activeExecutionWorkflow?.executionAgent, "engineer");
                assertEquals(rebound?.activeExecutionWorkflow?.executionCwd, fixture.worktreePath);
                assertEquals(modelCalls, 0);

                await runtime.promptSession(sessionId, { initialRequest: "Review the implemented change." });
                const afterTurn = runtime.getSessionSnapshot(sessionId);
                assertEquals(afterTurn?.activeExecutionWorkflow?.executionCwd, fixture.worktreePath);
                assertEquals(modelCalls, 1);
                assertStringIncludes(systemPrompt, "You are the Plan Engineer");
            } finally {
                unsubscribe();
                runtime.closeAllSessions();
            }
        },
    );
}

test("load-plan rebinds an implemented Plan follow-up from Router to its execution Agent and worktree", async () => {
    await assertImplementedFollowUpRebindsFromAgent("router");
});

test("load-plan rebinds an implemented Plan follow-up from Planner to its execution Agent and worktree", async () => {
    await assertImplementedFollowUpRebindsFromAgent("planner");
});

test("load-plan follow-up replaces the TUI Session with one rooted in the execution worktree", async () => {
    await withRuntimeCommandFixture(
        "runwield-load-plan-follow-up-replacement-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const fixture = await prepareImportedFollowUpPlan(projectRoot);
            const { runtime, sessionId } = await createRuntime(projectRoot, "planner");
            const ui = makeUi(["follow_up"]);
            let replacementId = "";
            const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "session_replaced") replacementId = event.newSessionId;
            });
            let systemPrompt = "";
            setModelResponseFactory((context: TranscriptContext) => {
                systemPrompt = getCurrentSystemPrompt(context.messages);
                return fauxAssistantMessage(fauxText("Follow-up response."));
            });
            try {
                await runLoadPlanCommand([fixture.planName], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });

                const replacement = runtime.getSessionSnapshot(sessionId);
                assertEquals(replacementId, sessionId);
                assertEquals(replacement?.cwd, fixture.worktreePath);
                assertEquals(replacement?.activeAgent, "plan-engineer");
                assertEquals(replacement?.activeExecutionWorkflow?.executionCwd, fixture.worktreePath);
                assertEquals(await git(fixture.worktreePath, ["branch", "--show-current"]), fixture.worktreeBranch);

                await runtime.promptSession(sessionId, { initialRequest: "Review the implemented change." });
                const afterTurn = runtime.getSessionSnapshot(sessionId);
                assertEquals(afterTurn?.cwd, fixture.worktreePath);
                assertEquals(afterTurn?.activeExecutionWorkflow?.executionCwd, fixture.worktreePath);
                assertStringIncludes(systemPrompt, "You are the Plan Engineer");
            } finally {
                unsubscribe();
                runtime.closeAllSessions();
            }
        },
    );
});

test("sibling dependency resolution reads canonical child Plans from the fixture catalogue", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "ready_for_work" });
        await writePlan(projectRoot, "epic/01-first", { status: "verified", parentPlan: "epic" });
        await writePlan(projectRoot, "epic/02-second", { status: "implemented", parentPlan: "epic" });

        await writePlan(projectRoot, "epic/04-attested", { status: "user_verified", parentPlan: "epic" });

        const dependencies = await checkoutPlanDocuments
            .open(projectRoot)
            .siblingDependencies("epic", ["01-first", "epic/02-second", "03-missing", "04-attested"]);

        assertEquals(
            dependencies.map(({ dependency, planName, status, state }) => ({ dependency, planName, status, state })),
            [
                { dependency: "01-first", planName: "epic/01-first", status: "verified", state: "verified" },
                {
                    dependency: "epic/02-second",
                    planName: "epic/02-second",
                    status: "implemented",
                    state: "unverified",
                },
                { dependency: "03-missing", planName: undefined, status: undefined, state: "missing" },
                {
                    dependency: "04-attested",
                    planName: "epic/04-attested",
                    status: "user_verified",
                    state: "user_verified",
                },
            ],
        );
    });
});

test("load-plan discovers real top-level Plans and leaves child Plans out of the picker", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "draft" });
        await writePlan(projectRoot, "epic/child", { parentPlan: "epic", status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["epic", "cancel"]);
        try {
            await runLoadPlanCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(ui.prompts[0], "Load plan:");
            assertStringIncludes(ui.messages.join("\n"), "Plan loaded: epic");
            assertEquals(ui.messages.join("\n").includes("Plan loaded: epic/child"), false);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

for (const otherDocument of ["available", "unavailable"] as const) {
    test(`load-plan rejects a picker choice from another Project with the same Plan ID (${otherDocument} document)`, async () => {
        await withRuntimeCommandFixture("runwield-picker-project-", async ({ projectRoot, alternateRoot }) => {
            const planId = "shared-plan-id";
            const planName = "proposal";
            for (const [root, heading] of [
                [projectRoot, "First Project"],
                [alternateRoot, "Second Project"],
            ]) {
                const path = join(root, `${planName}.md`);
                await fsWriteFile(path, `---\nplanId: ${planId}\nstatus: draft\n---\n# ${heading}\n`);
                const imported = await importPlans(root, path);
                assertEquals(imported.importedPlanIds, [planId]);
            }
            const first = (await checkoutPlanDocuments.open(projectRoot).load(planName))!;
            const second = (await checkoutPlanDocuments.open(alternateRoot).load(planName))!;
            assertEquals(first.body, "# First Project\n");
            assertEquals(second.body, "# Second Project\n");
            const displacedDocument = `${second.path}.unavailable`;
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi([planName]);
            const promptSelect = ui.uiAPI.promptSelect;
            ui.uiAPI.promptSelect = async (title, options, config) => {
                const choice = await promptSelect(title, options, config);
                if (title !== "Load plan:") return choice;
                assertEquals(
                    options.map((option) => option.value),
                    [planName],
                );
                const switched = await runtime.switchAgent(sessionId, { agentName: "router", cwd: alternateRoot });
                assertEquals(switched.ok, true);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.cwd, alternateRoot);
                if (otherDocument === "unavailable") await fsRename(second.path, displacedDocument);
                return choice;
            };
            try {
                await assertRejects(
                    () => runLoadPlanCommand([], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI }),
                    PlanAccessMismatchError,
                    "The selected Plan belongs to another Project.",
                );
                assertEquals(ui.prompts, ["Load plan:"]);
                assertEquals(ui.messages, []);
                if (otherDocument === "unavailable") await fsRename(displacedDocument, second.path);
                assertEquals(await checkoutPlanDocuments.open(projectRoot).load(planName), first);
                assertEquals(await checkoutPlanDocuments.open(alternateRoot).load(planName), second);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("load-plan reports an empty real Plan catalogue without touching the checkout", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi([]);
        try {
            await runLoadPlanCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(ui.messages, ["No plans available, start one by entering a new request"]);
            assertEquals(ui.editor.disableSubmit, false);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

async function snapshotPickerFiles(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    async function visit(path: string, relativePath: string) {
        for await (const entry of await fsReaddir(path, { withFileTypes: true })) {
            const child = join(path, entry.name);
            const key = `${relativePath}/${entry.name}`;
            if (entry.isDirectory()) {
                result[key] = "directory";
                await visit(child, key);
            } else if (entry.isSymbolicLink()) {
                result[key] = `symlink:${await fsReadlink(child)}`;
            } else {
                result[key] = Array.from(await fsReadFile(child)).join(",");
            }
        }
    }
    await visit(root, "");
    return result;
}

for (const runtimeState of ["absent", "legacy", "mixed"] as const) {
    test(`load-plan picker is read-only with ${runtimeState} runtime state`, async () => {
        await withRuntimeCommandFixture("runwield-picker-read-only-", async ({ projectRoot, homeDir }) => {
            // Seed documents as a user would. No store call may pre-migrate this fixture.
            await fsMkdir(join(projectRoot, "docs/plans/epic"), { recursive: true });
            await fsWriteFile(
                join(projectRoot, "docs/plans/epic.md"),
                "---\nclassification: PROJECT\nstatus: ready_for_work\n---\n# Epic\n",
            );
            await fsWriteFile(
                join(projectRoot, "docs/plans/epic/child.md"),
                "---\nparentPlan: epic\nstatus: in_progress\n---\n# Child\n",
            );
            await fsWriteFile(join(projectRoot, "docs/plans/external.md"), "# External draft\n");
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const runtimeRoot = getRunWieldRuntimeDir(projectRoot);
            if (runtimeState !== "absent") {
                await fsMkdir(join(runtimeRoot, "controller/plans"), { recursive: true });
                await fsWriteFile(join(runtimeRoot, "controller/plans/old.json"), "legacy controller\n");
                await fsMkdir(join(runtimeRoot, "plan-transitions"), { recursive: true });
                await fsWriteFile(join(runtimeRoot, "plan-transitions/unfinished.json"), "unfinished\n");
            }
            if (runtimeState === "mixed") {
                await fsMkdir(join(runtimeRoot, "internal/controller/plans"), { recursive: true });
                await fsWriteFile(join(runtimeRoot, "internal/controller/plans/new.json"), "current controller\n");
            }
            const beforeProject = await snapshotPickerFiles(projectRoot);
            const beforeHome = await snapshotPickerFiles(homeDir);
            const beforeSession = runtime.getSessionSnapshot(sessionId);
            const ui = makeUi([null]);
            try {
                // Completion is also browsing, before any Plan is selected.
                process.chdir(projectRoot);
                assertEquals(
                    (await getLoadPlanCompletions("ext")).map((item) => item.value),
                    [],
                );
                await runLoadPlanCommand([], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });
                assertEquals(ui.prompts, []);
                assertEquals(
                    ui.messages.some((message) => /no.*plans/i.test(message)),
                    true,
                );
                assertEquals(await snapshotPickerFiles(projectRoot), beforeProject);
                assertEquals(await snapshotPickerFiles(homeDir), beforeHome);
                assertEquals(runtime.getSessionSnapshot(sessionId), beforeSession);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("load-plan browses a saved Epic and its children without preparing its branch", async () => {
    await withRuntimeCommandFixture("runwield-epic-picker-", async ({ homeDir }) => {
        const fixture = await packageFixture();
        const projectRoot = fixture.root;
        try {
            await createPlanPackageFixture(fixture.identity, {
                planId: "epic-id",
                name: "epic",
                definition: { classification: "PROJECT", status: "ready_for_work" },
            });
            await createPlanPackageFixture(fixture.identity, {
                planId: "child-id",
                name: "epic/child",
                parentPlanId: "epic-id",
                definition: { classification: "PLANNED_CHANGE", status: "draft", order: 1 },
            });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["epic", "pick_child", "epic/child", "view", "back", null, "cancel"]);
            try {
                const beforeProject = await snapshotPickerFiles(projectRoot);
                const beforeHome = await snapshotPickerFiles(homeDir);
                const beforeSession = runtime.getSessionSnapshot(sessionId);
                await runLoadPlanCommand([], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals(ui.prompts.slice(0, 3), [
                    "Load plan:",
                    "What would you like to do with this Epic?",
                    "Load child Plan:",
                ]);
                assertStringIncludes(ui.messages.join("\n"), "Planned Change: epic/child");
                assertEquals(await snapshotPickerFiles(projectRoot), beforeProject);
                assertEquals(await snapshotPickerFiles(homeDir), beforeHome);
                assertEquals(runtime.getSessionSnapshot(sessionId), beforeSession);
            } finally {
                runtime.closeAllSessions();
            }
        } finally {
            await fixture.cleanup();
        }
    });
});

test("the next imported Epic child reads its family and saved revision while resuming its original checkout", async () => {
    await withRuntimeCommandFixture("runwield-imported-epic-child-", async ({ setModelResponseFactory }) => {
        const fixture = await packageFixture();
        const root = fixture.root;
        const name = "epic/next";
        const planId = "next-child";
        const { runtime, sessionId } = await createRuntime(root);
        try {
            await createPlanPackageFixture(fixture.identity, {
                name: "epic",
                planId: "epic-parent",
                definition: { classification: "PROJECT", status: "ready_for_work" },
            });
            await createPlanPackageFixture(fixture.identity, {
                name: "epic/first",
                planId: "first-child",
                parentPlanId: "epic-parent",
                definition: { classification: "PLANNED_CHANGE", status: "verified", order: 1 },
            });
            const path = join("docs/plans", `${name}.md`);
            const header = `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: draft\nparentPlan: epic\norder: 2\ndependencies: [first]\n---\n`;
            await fsMkdir(join(root, "docs/plans/epic"), { recursive: true });
            await fsWriteFile(join(root, path), `${header}# Saved Plan prose\n`);
            await git(root, ["add", path]);
            await git(root, ["commit", "-m", "Add child draft"]);
            const attempt = await createTestWorktreeAttempt({ projectRoot: root, planName: name, planId });
            await updateEntry(root, attempt.id, { status: "completed" });
            const imported = await importPlans(root, join(root, path));
            assertEquals(imported.kind, "committed");
            const attemptPath = join(attempt.path, path);
            const retained = `${header}# Original checkout prose\n`;
            await fsWriteFile(attemptPath, retained);
            await fsRm(join(root, path));
            const saved = await checkoutPlanStore.open(root)?.resolveAuthoredPlan(name, planId);
            if (!saved) throw new Error("The imported draft is missing from the Plan Store.");
            assertEquals(saved.body.trim(), "# Original checkout prose");

            let called = false;
            setModelResponseFactory(() => {
                if (called) return fauxAssistantMessage(fauxText("Read the saved draft."));
                called = true;
                return fauxAssistantMessage(fauxToolCall("plan_written", { planName: name, readForRevision: true }));
            });
            const replies: { isError: boolean; output: string }[] = [];
            const unsubscribe = runtime.subscribeSessionEvents(sessionId, (event) => {
                if (event.type === "tool_end" && event.toolName === "plan_written") {
                    replies.push({ isError: event.isError, output: event.output });
                }
            });
            const ui = makeUi(["pick_child", "__next_child__", "resume"]);
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
            } finally {
                unsubscribe();
            }

            assertEquals(
                ui.messages.some((message) => message.includes("Could not inspect parent Epic")),
                false,
            );
            assertEquals(
                replies.map(({ isError }) => isError),
                [false],
                JSON.stringify(replies),
            );
            assertStringIncludes(replies[0].output, "# Original checkout prose");
            assertStringIncludes(replies[0].output, `expectedRevision: ${JSON.stringify(saved.revision)}`);
            assertEquals(await fsReadFile(attemptPath, "utf8"), retained);
        } finally {
            runtime.closeAllSessions();
            await fixture.cleanup();
        }
    });
});

test("load-plan resumes an older retained release draft before its unnamed Epic has a branch", async () => {
    await withRuntimeCommandFixture("runwield-legacy-release-draft-", async ({ setModelResponseFactory }) => {
        const root = await recoverableArchiveFixture.checkout();
        await withRetainedPlanFixture(root, async () => {
            const parentName = "family";
            const childName = "family/legacy";
            const defaultEpicBranch = "epic/family";
            await git(root, ["switch", "-c", "release"]);
            await fsWriteFile(join(root, "release-only.txt"), "Release baseline");
            await git(root, ["add", "release-only.txt"]);
            await git(root, ["commit", "-m", "Create the actual release baseline"]);
            const release = await git(root, ["rev-parse", "HEAD"]);
            await git(root, ["switch", "-"]);
            await writePlan(root, parentName, {
                classification: "PROJECT",
                type: "epic",
                planId: "legacy-release-epic",
                status: "ready_for_work",
            });
            const prose = "Preserve the original release-specific scope.";
            const childPath = await seedPlan(root, childName, `# Legacy release draft\n\n${prose}`, {
                classification: "PLANNED_CHANGE",
                planId: "legacy-release-draft",
                parentPlan: parentName,
                status: "draft",
                targetBranch: "release",
            });
            const before = await fsReadFile(childPath, "utf8");
            assertEquals(parsePlanFrontMatter(before).attrs.inheritEpicTargetBranch, undefined);
            const { runtime, sessionId } = await createRuntime(root);
            const context: string[] = [];
            setModelResponseFactory((request) => {
                context.push(JSON.stringify(request.messages));
                return fauxAssistantMessage(fauxText("The saved Plan is open for planning."));
            });
            try {
                const browsed = makeUi(["cancel"]);
                await runLoadPlanCommand([childName], { sessionRuntime: runtime, sessionId, uiAPI: browsed.uiAPI });
                assertStringIncludes(browsed.messages.join("\n"), `Plan loaded: ${childName}`);
                assertEquals(
                    browsed.promptOptions.flat().some(({ value }) => value === "resume"),
                    true,
                );
                assertEquals(await fsReadFile(childPath, "utf8"), before);
                assertEquals(await git(root, ["branch", "--list", defaultEpicBranch]), "");
                assertEquals((await listEntries(root)).length, 0);

                const resumed = makeUi(["resume"]);
                await runLoadPlanCommand([childName], { sessionRuntime: runtime, sessionId, uiAPI: resumed.uiAPI });
                const attempt = (await listEntries(root)).find(({ planName }) => planName === childName);
                assertEquals(attempt?.status, "planning", resumed.messages.join("\n"));
                assertEquals(attempt?.baseBranch, "release");
                assertEquals(attempt?.baseCommit, release);
                if (!attempt) throw new Error("The retained planning worktree was not registered.");
                assertEquals(await fsReadFile(join(attempt.path, "release-only.txt"), "utf8"), "Release baseline");
                const copied = await fsReadFile(join(attempt.path, "docs/plans", `${childName}.md`), "utf8");
                assertStringIncludes(copied, prose);
                assertEquals(parsePlanFrontMatter(copied).attrs.inheritEpicTargetBranch, false);
                assertStringIncludes(context.join("\n"), childName);
                assertEquals(await git(root, ["rev-parse", "release"]), release);
                assertEquals(await git(root, ["branch", "--list", defaultEpicBranch]), "");
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

for (const branchParent of ["missing", "foreign"] as const) {
    test(`Retained child lookup rejects a release child when the published Epic is ${branchParent}`, async () => {
        await withRuntimeCommandFixture("runwield-legacy-release-ownership-", async () => {
            const root = await recoverableArchiveFixture.checkout();
            await withRetainedPlanFixture(root, async () => {
                const child = {
                    classification: "PLANNED_CHANGE",
                    parentPlan: "family",
                    planId: "legacy-release-child",
                    targetBranch: "release",
                    status: "draft",
                } as const;
                const branch = "epic/family";
                const name = "family/legacy";
                await git(root, ["branch", "release"]);
                await git(root, ["switch", "-c", branch]);
                if (branchParent === "foreign") {
                    await writePlan(root, "family", {
                        classification: "PROJECT",
                        type: "epic",
                        planId: "foreign-release-epic",
                        status: "ready_for_work",
                    });
                }
                await writePlan(root, name, { ...child, targetBranch: branch }, "# Unverified branch child");
                await git(root, ["add", "docs/plans"]);
                await git(root, ["commit", "-m", "Record the branch occupant"]);
                const head = await git(root, ["rev-parse", "HEAD"]);
                await git(root, ["switch", "-"]);
                await writePlan(root, "family", {
                    classification: "PROJECT",
                    type: "epic",
                    planId: "owned-release-epic",
                    status: "ready_for_work",
                });
                const path = await seedPlan(root, name, "# Retained release-specific Plan", child);
                const before = await fsReadFile(path, "utf8");
                await assertRejects(
                    () => checkoutPlanLocations.inspect(root, name),
                    PlanAccessMismatchError,
                    "different or unverified Epic identity",
                );
                assertEquals(await fsReadFile(path, "utf8"), before);
                assertEquals(await git(root, ["rev-parse", branch]), head);
                assertEquals(await listEntries(root), []);
            });
        });
    });
}

for (const scenario of ["explicit opt-out", "older saved target", "distinct independent child"] as const) {
    test(`Retained child preparation follows the published name by identity: ${scenario}`, async () => {
        await withRuntimeCommandFixture("runwield-retained-child-rename-", async () => {
            const root = await recoverableArchiveFixture.checkout();
            await withRetainedPlanFixture(root, async () => {
                const epic = "family";
                const branch = "epic/family";
                const oldName = "family/old";
                const newName = "family/new";
                const independent = scenario === "distinct independent child";
                const planId = "legacy-shared-child-id";
                const parent = {
                    classification: "PROJECT",
                    type: "epic",
                    planId: "renamed-child-epic",
                    status: "ready_for_work",
                } as const;
                const child = { classification: "PLANNED_CHANGE", parentPlan: epic, planId, status: "draft" } as const;

                await git(root, ["branch", "release"]);
                const release = await git(root, ["rev-parse", "release"]);
                await git(root, ["switch", "-c", branch]);
                await writePlan(root, epic, parent, "# The branch owns this Epic");
                const currentProse = "Current published child requirements.";
                await writePlan(
                    root,
                    newName,
                    {
                        ...child,
                        planId: independent ? "different-published-child" : planId,
                        targetBranch: branch,
                    },
                    `# Published child\n\n${currentProse}`,
                );
                await git(root, ["add", "docs/plans"]);
                await git(root, ["commit", "-m", "Publish the child at its new name"]);
                const publishedHead = await git(root, ["rev-parse", "HEAD"]);
                await git(root, ["switch", "-"]);
                await writePlan(root, epic, parent, "# Saved Epic");
                const localProse = "Keep the existing release notes and draft edits.";
                const oldPath = await seedPlan(root, oldName, `# Local draft\n\n${localProse}`, {
                    ...child,
                    targetBranch: "release",
                    ...(scenario !== "older saved target" ? { inheritEpicTargetBranch: false } : {}),
                });
                const before = await fsReadFile(oldPath, "utf8");
                const delivery = await readEpicDeliveryState(root, epic);
                assertEquals(
                    delivery?.children.map(({ name }) => name).sort(),
                    independent ? [newName, oldName] : [newName],
                );
                const prepare = (planName: string) => checkoutPlanning.prepareSession({ projectRoot: root, planName });
                if (independent) {
                    const legacy = await prepare(oldName);
                    const [entry] = await listEntries(root);
                    assertEquals([entry?.planName, entry?.baseBranch], [oldName, "release"]);
                    assertEquals(legacy.documentRoot, entry.path);
                    assertEquals(legacy.plan?.attrs.planId, planId);
                    assertStringIncludes(legacy.plan?.body || "", localProse);
                } else {
                    await assertRejects(() => prepare(oldName), PlanAccessMismatchError, `now named ${newName}`);
                    assertEquals(await listEntries(root), []);
                    assertEquals(
                        (await git(root, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)?.length,
                        1,
                    );
                }
                assertEquals(await fsReadFile(oldPath, "utf8"), before);
                assertEquals(await git(root, ["rev-parse", "release"]), release);
                const prepared = await prepare(newName);
                const current = (await listEntries(root)).find(({ planName }) => planName === newName);
                assertExists(current, "The current published child has no planning worktree.");
                assertEquals(current.baseBranch, branch);
                assertEquals(current.baseCommit, publishedHead);
                assertEquals(prepared.documentRoot, current.path);
                assertEquals(prepared.plan?.attrs.planId, independent ? "different-published-child" : planId);
                assertStringIncludes(prepared.plan?.body || "", currentProse);
                assertEquals(
                    (await listEntries(root)).map(({ planName }) => planName).sort(),
                    independent ? [newName, oldName] : [newName],
                );
            });
        });
    });
}

test("load-plan picker leaves a registered Git worktree and recreated legacy records untouched", async () => {
    await withRuntimeCommandFixture("runwield-picker-worktree-", async ({ homeDir }) => {
        const projectRoot = await recoverableArchiveFixture.checkout({ prefix: "runwield-picker-git-" });
        return await withRetainedPlanFixture(projectRoot, async () => {
            let worktreePath = "";
            try {
                await writePlan(projectRoot, "unfinished", { status: "in_progress", planId: "unfinished-plan" });
                await git(projectRoot, ["add", "docs/plans"]);
                await git(projectRoot, ["commit", "-m", "Plan fixture"]);
                const attempt = await createTestWorktreeAttempt({
                    projectRoot,
                    planName: "unfinished",
                    planId: "unfinished-plan",
                    attemptId: "picker-attempt",
                });
                worktreePath = attempt.path;
                const { runtime, sessionId } = await createRuntime(projectRoot);
                // An old writer recreates records after the project was migrated.
                const primaryLegacy = getRunWieldRuntimeDir(projectRoot);
                const selectedLegacy = getRunWieldRuntimeDir(worktreePath);
                await fsMkdir(join(primaryLegacy, "controller/plans"), { recursive: true });
                await fsWriteFile(join(primaryLegacy, "controller/plans/unfinished.json"), "old writer\n");
                await fsMkdir(join(selectedLegacy, "plan-locks"), { recursive: true });
                await fsMkdir(join(selectedLegacy, "plan-transitions"), { recursive: true });
                await fsWriteFile(join(selectedLegacy, "plan-transitions/unfinished.json"), "unfinished transition\n");
                const beforeProject = await snapshotPickerFiles(projectRoot);
                const beforeWorktree = await snapshotPickerFiles(worktreePath);
                const beforeHome = await snapshotPickerFiles(homeDir);
                const ui = makeUi([null]);
                try {
                    await runLoadPlanCommand([], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                    });
                    assertEquals(ui.prompts, ["Load plan:"]);
                    assertEquals(
                        ui.promptOptions[0].map((option) => option.value),
                        ["unfinished"],
                    );
                    assertEquals(ui.messages, []);
                    assertEquals(await snapshotPickerFiles(projectRoot), beforeProject);
                    assertEquals(await snapshotPickerFiles(worktreePath), beforeWorktree);
                    assertEquals(await snapshotPickerFiles(homeDir), beforeHome);
                } finally {
                    runtime.closeAllSessions();
                }
            } finally {
                if (worktreePath) await git(projectRoot, ["worktree", "remove", "--force", worktreePath]);
                await fsRm(projectRoot, { recursive: true });
            }
        });
    });
});

test("load-plan archives a verified Plan through the real Plan store", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "finished", { status: "verified" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["archive"]);
        try {
            await runLoadPlanCommand(["finished"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            await waitForArchive(ui);

            assertEquals(await checkoutPlanDocuments.open(projectRoot).load("finished"), null);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).archived("finished"))?.attrs.archivedFromStatus,
                "verified",
            );
            assertStringIncludes(ui.messages.join("\n"), "Archived finished");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

for (const classification of ["PLANNED_CHANGE", "PROJECT"] as const) {
    test(`loading a reviewed ${classification} with a contained candidate does not settle publication`, async () => {
        await withRuntimeCommandFixture("runwield-load-unsettled-", async () => {
            const fixture = await packageFixture();
            let closeSession: (() => void) | undefined;
            try {
                const { root, identity } = fixture;
                const branch = await git(root, ["branch", "--show-current"]);
                const commit = await git(root, ["rev-parse", "HEAD"]);
                await createPlanPackageFixture(identity, {
                    name: "unsettled",
                    definition: {
                        classification,
                        status: "reviewed",
                        targetBranch: branch,
                        ...(classification === "PROJECT"
                            ? { epicDeliveryTargetBranch: branch }
                            : { executionAgent: "engineer", collaborationRecommendation: "autonomous" }),
                    },
                });
                const documents = checkoutPlanDocuments.open(root);
                const reviewed = await documents.resolve("unsettled");
                const evidence: Partial<PlanFrontMatterInput> =
                    classification === "PROJECT"
                        ? { validatedCommit: commit }
                        : {
                              deliveryEvidence: {
                                  version: 1,
                                  mode: "worktree_merge",
                                  executionCommit: commit,
                                  targetBranch: branch,
                                  targetHeadBeforeMerge: commit,
                              },
                          };
                await seedPlanState(root, "unsettled", evidence, reviewed.attrs, {
                    expectedRevision: reviewed.revision,
                });
                const before = await documents.resolve("unsettled");
                assertEquals(
                    classification === "PROJECT" ? before.attrs.validatedCommit : before.attrs.deliveryEvidence,
                    classification === "PROJECT" ? commit : evidence.deliveryEvidence,
                );
                const { runtime, sessionId } = await createRuntime(root);
                closeSession = () => runtime.closeAllSessions();
                const ui = makeUi(["cancel"]);
                await runLoadPlanCommand(["unsettled"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertStringIncludes(ui.messages.join("\n"), "Status: reviewed");
                assertEquals((await documents.resolve("unsettled")).revision, before.revision);
                assertEquals(
                    ui.promptOptions[0]?.some(
                        ({ value }) => value === (classification === "PROJECT" ? "resume_publication" : "validate"),
                    ),
                    true,
                );
                assertEquals(await git(root, ["rev-parse", branch]), commit);
            } finally {
                closeSession?.();
                await fixture.cleanup();
            }
        });
    });
}

async function verifyPlanForArchive(projectRoot: string, planName: string, hasGit: boolean): Promise<string> {
    if (hasGit) {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
    } else {
        workflowExecutionPreferences.rememberNonGitConsent(projectRoot, "featurePlan");
    }
    setExactProjectCustomSetting("verification_command", "test -f result.txt", projectRoot);
    setExactProjectCustomSetting("codereview", "none", projectRoot);
    await setCustomSetting("workRecords", { autoGenerateOnPlanCompletion: false }, "project", projectRoot);
    if (hasGit) {
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "Save verification settings"]);
    }
    const planId = `${planName}-plan`;
    await writePlan(projectRoot, planName, {
        planId,
        status: "draft",
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
        ...(hasGit && { targetBranch: "main" }),
    });
    return await checkoutPlanAccess.withWorkflow(projectRoot, planName, async () => {
        await recordPlanEvent({ cwd: projectRoot, planName, event: "review_approved", currentStatus: "draft" });
        await recordPlanEvent({ cwd: projectRoot, planName, event: "readiness_passed", currentStatus: "approved" });
        const ready = await checkoutPlanDocuments.open(projectRoot).resolve(planName);
        const workflow = await startActiveExecutionWorkflow({
            cwd: projectRoot,
            planName,
            currentStatus: "ready_for_work",
            triageMeta: ready.attrs,
        });
        assertExists(workflow.executionCwd);
        await fsWriteFile(join(workflow.executionCwd, "result.txt"), "Verified change\n");
        const planWorkflow = await openCheckoutWorkflow({ cwd: projectRoot, planName, planId });
        const attemptId = workflow.packageAttemptId || workflow.worktreeId;
        assertExists(attemptId);
        const attempt = await planWorkflow.resumeAttempt({ attemptId });
        await attempt.acceptCompletion({});
        let hostResume: ValidationHostResume | undefined;
        for (let turn = 0; turn < 8; turn++) {
            const result = await runValidationAttempt({
                projectRoot,
                planName,
                runtime: { kind: "host" },
                hostResume,
            });
            if (result.kind === "verified") return attemptId;
            const request = result.kind === "host_request" ? result.hostRequest : undefined;
            if (request?.kind !== "reviewer")
                throw new Error(`Unexpected validation result: ${JSON.stringify(result)}`);
            hostResume = {
                kind: "reviewer",
                identity: request.identity,
                outcome: { approved: true },
                coverage: coverage(request),
            };
        }
        throw new Error("Workflow Validation did not finish.");
    });
}

for (const hasGit of [true, false]) {
    test(`load-plan archives a verified Plan after ${hasGit ? "Git publication" : "non-Git in-place validation"}`, async () => {
        await withRuntimeCommandFixture("runwield-load-plan-completed-", async ({ projectRoot }) => {
            const planName = "finished";
            const attemptId = await verifyPlanForArchive(projectRoot, planName, hasGit);
            const controller = join(resolveProjectRuntimeLayout(projectRoot).primary.internalRoot, "controller");
            await fsRm(controller, { recursive: true, force: true });
            const documents = checkoutPlanDocuments.open(projectRoot);
            const verified = await documents.resolve(planName);
            assertEquals(verified.attrs.status, "verified");
            assertEquals(verified.attrs.deliveryEvidence?.mode, hasGit ? "worktree_merge" : "non_git_in_place");
            const receipt = await checkoutPlanPublication.readReference(projectRoot, planName, verified.attrs.planId);
            assertEquals(receipt?.attemptId, attemptId);
            assertEquals(await pathExists(join(projectRoot, "docs/plans", `${planName}.md`)), false);
            if (hasGit) assertEquals(await git(projectRoot, ["show", "main:result.txt"]), "Verified change");
            else assertEquals(await fsReadFile(join(projectRoot, "result.txt"), "utf8"), "Verified change\n");

            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["archive"]);
            try {
                await runLoadPlanCommand([planName], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                await waitForArchive(ui);
                assertEquals(ui.prompts[0], "What would you like to do?");
                assertStringIncludes(
                    ui.messages.join("\n"),
                    "Saved Plan status: verified. Opening this Plan does not check delivery.",
                );
                assertEquals(await documents.load(planName), null);
                const archived = await documents.archived(planName);
                assertEquals(archived?.attrs.archivedFromStatus, "verified");
                assertEquals(archived?.body, verified.body);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("load-plan resumes publication, removes the worktree, and leaves Engineer in the primary checkout", async () => {
    await withRuntimeCommandFixture(
        "runwield-load-plan-published-session-",
        async ({ projectRoot, setModelResponseFactories }) => {
            return await withRetainedPlanFixture(projectRoot, async () => {
                const fixture = await prepareValidatedPublicationPlan(projectRoot);
                const { runtime, sessionId } = await createRuntime(fixture.worktreePath, "planner");
                const canonicalProjectRoot = await fsRealpath(projectRoot);
                const unsubscribe = runtime.subscribeSessionEvents(sessionId, () => {});
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxText("Warm turn reply.")),
                    () =>
                        fauxAssistantMessage(
                            fauxToolCall("bash", {
                                command: `${process.platform === "win32" ? "pwd -W" : "pwd"} && git branch --show-current && cat published-marker.txt`,
                            }),
                        ),
                    () => fauxAssistantMessage(fauxText("Shell checked.")),
                ]);
                const ui = makeUi(["validate"]);
                try {
                    await runtime.promptSession(sessionId, { initialRequest: "Warm the root Agent." });
                    await runLoadPlanCommand([fixture.planName], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                    });

                    const snapshot = runtime.getSessionSnapshot(sessionId);
                    assertEquals(
                        await pathExists(fixture.worktreePath),
                        false,
                        `Publication kept its execution checkout.\n${ui.messages.join("\n")}`,
                    );
                    assertEquals(await findById(projectRoot, fixture.worktreeId), null);
                    assertEquals(snapshot?.activeAgent, agentRegistry.ids.primary.ENGINEER);
                    assertEquals(snapshot?.cwd, canonicalProjectRoot);
                    assertEquals(snapshot?.activeExecutionWorkflow, null);

                    const shell = await captureForegroundProcess(bashFixtureExecutable(), {
                        cwd: canonicalProjectRoot,
                        args: [
                            "-c",
                            `${process.platform === "win32" ? "pwd -W" : "pwd"} && git branch --show-current && cat published-marker.txt`,
                        ],
                    });
                    assertEquals(shell.success, true, new TextDecoder().decode(shell.stderr));
                    const shellOutput = new TextDecoder().decode(shell.stdout);
                    assertStringIncludes(shellOutput.replaceAll("\\", "/"), canonicalProjectRoot.replaceAll("\\", "/"));
                    assertStringIncludes(shellOutput, "main");
                    assertStringIncludes(shellOutput, "from worktree");
                } finally {
                    unsubscribe();
                    runtime.closeAllSessions();
                }
            });
        },
    );
});

for (const confirmRemoval of [true, false]) {
    test(`User Verification carries the Plan to primary and ${confirmRemoval ? "removes" : "preserves"} the worktree after confirmation`, async () => {
        await withRuntimeCommandFixture("runwield-user-verification-authority-", async ({ projectRoot }) => {
            return await withRetainedPlanFixture(projectRoot, async () => {
                const fixture = await prepareImplementedFollowUpPlan(projectRoot);
                await updateEntry(projectRoot, "follow-up-worktree", { status: "active" });
                await setCustomSetting("workRecords", { autoGenerateOnPlanCompletion: false }, "project", projectRoot);
                const execution = await checkoutPlanDocuments.open(fixture.worktreePath).load(fixture.planName);
                if (!execution) throw new Error("Missing execution Plan");
                await fsWriteFile(execution.path, execution.markdown + "\nExecution-only completion notes.\n");
                const { runtime, sessionId } = await createRuntime(projectRoot);
                await runtime.switchAgent(sessionId, { agentName: "planner" });
                await runtime.switchAgent(sessionId, { agentName: "engineer", cwd: fixture.worktreePath });
                await runtime.setActiveExecutionWorkflow(sessionId, {
                    planName: fixture.planName,
                    projectRoot,
                    triageMeta: execution.attrs,
                    executionAgent: "engineer",
                    executionMode: "worktree",
                    executionCwd: fixture.worktreePath,
                });
                try {
                    const verify = makeUi(
                        ["user_verify", confirmRemoval ? "confirm" : "cancel"],
                        ["Shipped through the release PR."],
                    );
                    await runLoadPlanCommand([fixture.planName], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: verify.uiAPI,
                        editor: verify.editor,
                    });
                    const accepted = await checkoutPlanDocuments.open(projectRoot).load(fixture.planName);
                    assertEquals(accepted?.attrs.status, "user_verified");
                    assertEquals(accepted?.attrs.userVerificationNote, "Shipped through the release PR.");
                    assertEquals(accepted?.attrs.verifiedAt, undefined);
                    assertEquals(accepted?.attrs.deliveryEvidence, undefined);
                    assertStringIncludes(accepted?.body || "", "Execution-only completion notes.");
                    assertEquals(await pathExists(fixture.worktreePath), !confirmRemoval);
                    assertEquals(
                        (await findById(projectRoot, "follow-up-worktree"))?.status,
                        confirmRemoval ? undefined : "abandoned",
                    );
                    assertEquals(runtime.getSessionSnapshot(sessionId)?.cwd, await fsRealpath(projectRoot));
                    assertEquals(accepted?.attrs.documentWorktreeId, undefined);
                    assertEquals(accepted?.attrs.executionMode, undefined);

                    const reload = makeUi(confirmRemoval ? ["archive"] : ["archive", "cancel", "archive", "confirm"]);
                    await runLoadPlanCommand([fixture.planName], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: reload.uiAPI,
                        editor: reload.editor,
                    });
                    await waitForArchive(reload);
                    assertEquals(
                        reload.promptOptions[0].map((option) => option.value),
                        ["archive", "review", "view", "cancel"],
                    );
                    assertEquals(
                        reload.prompts.some((prompt) => prompt.startsWith("Plan recovery")),
                        false,
                    );
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).archived(fixture.planName))?.attrs
                            .archivedFromStatus,
                        "user_verified",
                    );
                    assertEquals(await pathExists(fixture.worktreePath), false);
                    assertEquals(await findById(projectRoot, "follow-up-worktree"), null);
                } finally {
                    runtime.closeAllSessions();
                    await git(projectRoot, ["worktree", "remove", "--force", fixture.worktreePath]).catch(() => {});
                }
            });
        });
    });
}

test("load-plan confirms cleanup of unregistered legacy recovery when archiving a User Verified Plan", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        return await withRetainedPlanFixture(projectRoot, async () => {
            await git(projectRoot, ["init", "-b", "main"]);
            await git(projectRoot, ["config", "user.email", "tests@example.com"]);
            await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
            await git(projectRoot, ["commit", "--allow-empty", "-m", "recovery fixture"]);
            const lostPath = `${projectRoot}/lost-worktree`;
            await writePlan(projectRoot, "finished-with-stale-worktree", {
                planId: "lost-plan",
                status: "user_verified",
                executionMode: "worktree",
                worktreeStatus: "validation_failed",
                worktreeId: "lost-worktree",
                worktreePath: lostPath,
                worktreeBranch: "worktree/lost-worktree",
                worktreeBaseBranch: "main",
            });
            await seedPlanController(
                projectRoot,
                { planId: "lost-plan", planName: "finished-with-stale-worktree" },
                {},
                {
                    recovery: {
                        worktreeId: "lost-worktree",
                        worktreePath: lostPath,
                        worktreeBranch: "worktree/lost-worktree",
                        worktreeBaseBranch: "main",
                        worktreeStatus: "validation_failed",
                    },
                },
            );
            assertEquals(await findById(projectRoot, "lost-worktree"), null);
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["archive", "confirm"]);
            try {
                await runLoadPlanCommand(["finished-with-stale-worktree"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });
                await waitForArchive(ui);

                assertEquals(await checkoutPlanDocuments.open(projectRoot).load("finished-with-stale-worktree"), null);
                const archived = await checkoutPlanDocuments.open(projectRoot).archived("finished-with-stale-worktree");
                assertEquals(archived?.attrs.archivedFromStatus, "user_verified");
                assertEquals(archived?.attrs.worktreeStatus, undefined, "unregistered recovery hints remain cleared");
                assertEquals(archived?.attrs.worktreeId, undefined);
                assertEquals(archived?.attrs.worktreePath, undefined);
                const archivedDocument = parsePlanFrontMatter(archived?.markdown || "").attrs;
                assertEquals(archivedDocument.worktreeStatus, undefined, "archives do not contain runtime state");
                assertEquals(archivedDocument.worktreeId, undefined);
                assertStringIncludes(ui.messages.join("\n"), "Archived finished-with-stale-worktree");
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

test("load-plan archives a verified Epic with every child Plan and keeps the folder structure", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "verified" });
        await writePlan(projectRoot, "epic/01-first", { status: "verified", parentPlan: "epic", order: 1 });
        await writePlan(projectRoot, "epic/02-second", { status: "ready_for_work", parentPlan: "epic", order: 2 });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["archive_epic", "confirm"]);
        try {
            await runLoadPlanCommand(["epic"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            await waitForArchive(ui);

            assertEquals(await checkoutPlanDocuments.open(projectRoot).load("epic"), null);
            assertEquals(await checkoutPlanDocuments.open(projectRoot).load("epic/01-first"), null);
            assertEquals(await checkoutPlanDocuments.open(projectRoot).load("epic/02-second"), null);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).archived("epic"))?.attrs.archivedFromStatus,
                "verified",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).archived("epic/01-first"))?.attrs.archivedFromStatus,
                "verified",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).archived("epic/02-second"))?.attrs.archivedFromStatus,
                "ready_for_work",
            );
            for (const name of ["epic", "epic/01-first", "epic/02-second"]) {
                const archived = await checkoutPlanDocuments.open(projectRoot).archived(name);
                assertEquals(archived?.path.includes("/.wld/projects/"), true);
                await fsStat(archived!.path);
            }
            assertEquals(await pathExists(`${projectRoot}/docs/plans/epic`), false);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan refuses to archive an Epic whose child has a recoverable worktree", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async () => {
        const projectRoot = await recoverableArchiveFixture.checkout();
        return await withRetainedPlanFixture(projectRoot, async () => {
            await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "verified" });
            await writePlan(projectRoot, "epic/child", {
                planId: "active-child",
                status: "ready_for_work",
                parentPlan: "epic",
                worktreeStatus: "active",
            });
            await git(projectRoot, ["add", "docs"]);
            await git(projectRoot, ["commit", "-m", "Epic with recoverable child"]);
            const worktreePath = `${projectRoot}-child`;
            await git(projectRoot, ["worktree", "add", "-b", "worktree/child", worktreePath]);
            await addEntry(projectRoot, {
                id: "child-attempt",
                planId: "active-child",
                planName: "epic/child",
                path: worktreePath,
                branch: "worktree/child",
                baseBranch: "main",
                baseRef: "main",
                baseCommit: await git(projectRoot, ["rev-parse", "HEAD"]),
                baseTree: await git(projectRoot, ["rev-parse", "HEAD^{tree}"]),
                status: "active",
                createdAt: "2026-01-01T00:00:00.000Z",
                updatedAt: "2026-01-01T00:00:00.000Z",
            });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["archive_epic", "cancel"]);
            try {
                await runLoadPlanCommand(["epic"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });

                assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.status, "verified");
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("epic/child"))?.attrs.worktreeStatus,
                    "active",
                );
                assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("epic"), null);
                assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("epic/child"), null);
                assertStringIncludes(ui.messages.join("\n"), "epic/child");
                assertStringIncludes(ui.messages.join("\n"), "active");
            } finally {
                runtime.closeAllSessions();
                await git(projectRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
                await fsRm(projectRoot, { recursive: true });
            }
        });
    });
});

test("load-plan puts a draft Plan on hold through the lifecycle transaction", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "paused", { status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["hold"], ["Waiting for fixture input"]);
        try {
            await runLoadPlanCommand(["paused"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            const plan = await checkoutPlanDocuments.open(projectRoot).load("paused");
            assertEquals(plan?.attrs.status, "on_hold");
            assertEquals(plan?.attrs.holdReason, "Waiting for fixture input");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("putting a Plan on hold rejects a body edit made while the reason was open", async () => {
    const fixture = await packageFixture();
    try {
        const store = openProjectPlanStore(fixture.identity.projectId, { admitted: fixture.identity });
        const opened = await store.create({ planName: "paused", contextMarkdown: "Original plan.\n" });
        const ui = makeUi([]);
        ui.uiAPI.promptText = async () => {
            await store.editBody(opened.planId, { body: "New plan.\n", expectedRevision: opened.revision });
            return "Wait for review";
        };
        await assertRejects(
            () =>
                putPlanOnHold({
                    projectRoot: fixture.root,
                    plan: { planName: opened.name, attrs: opened.attrs, revision: opened.revision },
                    uiAPI: ui.uiAPI,
                }),
            Error,
            "changed",
        );
        const saved = await store.read(opened.planId);
        assertEquals(saved.attrs.status, "draft");
        assertEquals(saved.body, "New plan.\n");
    } finally {
        await fixture.cleanup();
    }
});

test("load-plan resumes an on-hold Plan after the real non-Git Resume Check", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "paused", {
            status: "on_hold",
            heldFromStatus: "draft",
            holdReason: "Waiting for fixture input",
        });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["resume", "cancel"]);
        try {
            await runLoadPlanCommand(["paused"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("paused"))?.attrs.status, "draft");
            assertStringIncludes(ui.messages.join("\n"), "Resumed from hold");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan marks an Epic done enough only after the real lifecycle write", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "ready_for_work" });
        await writePlan(projectRoot, "epic/child", {
            status: "ready_for_work",
            parentPlan: "epic",
            order: 1,
        });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["done_enough", "confirm", "cancel"]);
        try {
            await runLoadPlanCommand(["epic"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            const epic = await checkoutPlanDocuments.open(projectRoot).load("epic");
            assertEquals(epic?.attrs.status, "closed_without_verification");
            assertEquals(typeof epic?.attrs.epicDoneEnoughAt, "string");
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("epic/child"))?.attrs.status,
                "ready_for_work",
            );
            const reloaded = makeUi(["cancel"]);
            await runLoadPlanCommand(["epic"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: reloaded.uiAPI,
                editor: reloaded.editor,
            });
            assertEquals(
                reloaded.promptOptions.flat().some((option) => option.label.includes("Pick a child")),
                true,
            );
            assertEquals(
                ui.messages.some((message) => message.includes("status to verified")),
                false,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan distinguishes validated Epic children from pending publication", async () => {
    await withRuntimeCommandFixture("runwield-epic-publication-", async ({ projectRoot }) => {
        return await withRetainedPlanFixture(projectRoot, async () => {
            await prepareValidatedPublicationPlan(
                projectRoot,
                "epic/child",
                {
                    status: "validated",
                    parentPlan: "epic",
                    order: 1,
                },
                async () => {
                    await writePlan(projectRoot, "epic", {
                        classification: "PROJECT",
                        status: "validated",
                        epicCompletionMode: "done_enough",
                        epicDoneEnoughSummary: "All child plans are completed.",
                    });
                },
            );
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["publish:epic/child", "cancel"]);
            try {
                await runLoadPlanCommand(["epic"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });
                assertStringIncludes(ui.messages.join("\n"), "Publication is still pending for epic/child");
                assertEquals(
                    ui.messages.some((message) => message.includes("All child plans are completed")),
                    false,
                );
                assertEquals(
                    ui.promptOptions.flat().some((option) => option.value === "publish:epic/child"),
                    true,
                );
                assertStringIncludes(ui.messages.join("\n"), "Plan loaded: epic/child");
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

for (const ordinaryChildPending of [false, true]) {
    test(`load-plan ${ordinaryChildPending ? "withholds" : "offers"} integration retry with ${ordinaryChildPending ? "undelivered scope" : "only an open repair draft"}`, async () => {
        await withRuntimeCommandFixture("runwield-epic-retry-", async () => {
            const projectRoot = await recoverableArchiveFixture.checkout({ prefix: "runwield-epic-retry-git-" });
            return await withRetainedPlanFixture(projectRoot, async () => {
                await writePlan(projectRoot, "epic", {
                    classification: "PROJECT",
                    planId: "retry-owned-epic",
                    status: "implemented",
                    targetBranch: "epic/epic",
                    epicIntegrationReport: "docs/plans/epic/integration-report.md",
                });
                await writePlan(projectRoot, "epic/01-delivered", {
                    parentPlan: "epic",
                    status: "verified",
                    order: 1,
                });
                await git(projectRoot, ["add", "docs/plans"]);
                await git(projectRoot, ["commit", "-m", "Delivered Epic"]);
                await git(projectRoot, ["branch", "epic/epic"]);
                const primaryBranch = await git(projectRoot, ["branch", "--show-current"]);
                const base = await git(projectRoot, ["rev-parse", "HEAD"]);
                await git(projectRoot, ["switch", "-c", "release"]);
                await git(projectRoot, ["commit", "--allow-empty", "-m", "Deliver the independent child"]);
                const delivered = await git(projectRoot, ["rev-parse", "HEAD"]);
                const independent = {
                    parentPlan: "epic",
                    planId: "independent-load-plan-child",
                    status: "verified",
                    order: 4,
                    targetBranch: "release",
                    inheritEpicTargetBranch: false,
                    deliveryEvidence: {
                        version: 1,
                        mode: "worktree_merge",
                        executionCommit: delivered,
                        targetBranch: "release",
                        targetHeadBeforeMerge: base,
                    },
                } as const;
                await writePlan(projectRoot, "epic/04-independent", independent);
                await git(projectRoot, ["add", "docs/plans/epic/04-independent.md"]);
                await git(projectRoot, ["commit", "-m", "Publish the independently delivered Plan"]);
                await git(projectRoot, ["switch", primaryBranch]);
                await writePlan(projectRoot, "epic/04-independent", independent);

                const repairName = "epic/02-repair-integration-findings";
                await writePlan(projectRoot, repairName, {
                    parentPlan: "epic",
                    status: "draft",
                    order: 2,
                    targetBranch: "epic/epic",
                });
                if (ordinaryChildPending) {
                    await writePlan(projectRoot, "epic/03-pending", {
                        parentPlan: "epic",
                        status: "draft",
                        order: 3,
                    });
                }
                const { runtime, sessionId } = await createRuntime(projectRoot);
                const ui = makeUi(["pick_child", null, "cancel"]);
                try {
                    await runLoadPlanCommand(["epic"], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                    });
                    assertEquals(
                        ui.promptOptions[0].filter((option) => option.value === "integration_gate"),
                        ordinaryChildPending
                            ? []
                            : [{ value: "integration_gate", label: "Retry the integration gate" }],
                    );
                    assertEquals(
                        ui.promptOptions[1].some(({ value }) => value === "epic/04-independent"),
                        true,
                    );
                    if (!ordinaryChildPending) {
                        assertStringIncludes(ui.messages.join("\n"), repairName);
                        assertStringIncludes(ui.messages.join("\n"), "docs/plans/epic/integration-report.md");
                        assertStringIncludes(
                            ui.messages.join("\n"),
                            "Retry the integration gate or plan the repair child.",
                        );
                    }
                } finally {
                    runtime.closeAllSessions();
                }
            });
        });
    });
}

for (const foreign of ["Epic", "child"] as const) {
    test(`load-plan and integration gate reject a foreign retained ${foreign} with the same name on the default branch`, async () => {
        await withRuntimeCommandFixture("runwield-foreign-epic-gate-", async () => {
            const projectRoot = await recoverableArchiveFixture.checkout({ prefix: "runwield-foreign-epic-git-" });
            await withRetainedPlanFixture(projectRoot, async () => {
                const parent = {
                    classification: "PROJECT",
                    type: "epic",
                    status: "ready_for_work",
                    planId: "original-epic",
                } as const;
                const child = { parentPlan: "epic", status: "draft", planId: "original-child", order: 1 } as const;
                const branch = "epic/epic";
                await git(projectRoot, ["switch", "-c", branch]);
                await writePlan(
                    projectRoot,
                    "epic",
                    {
                        ...parent,
                        planId: foreign === "Epic" ? "foreign-epic" : parent.planId,
                    },
                    "# Saved branch Epic",
                );
                await writePlan(
                    projectRoot,
                    "epic/child",
                    {
                        ...child,
                        status: "user_verified",
                        planId: "foreign-child",
                    },
                    "# Foreign child accepted by someone else",
                );
                await git(projectRoot, ["add", "docs/plans"]);
                await git(projectRoot, ["commit", "-m", "Publish the other family"]);
                const foreignHead = await git(projectRoot, ["rev-parse", "HEAD"]);
                const foreignText = await git(projectRoot, ["show", `${branch}:docs/plans/epic/child.md`]);
                await git(projectRoot, ["switch", "-"]);
                await writePlan(projectRoot, "epic", parent, "# Local original requirements");
                await writePlan(projectRoot, "epic/child", child, "# Local unfinished work");
                const docs = checkoutPlanDocuments.open(projectRoot);
                const beforeEpic = await docs.load("epic");
                const beforeChild = await docs.load("epic/child");

                const { runtime, sessionId } = await createRuntime(projectRoot);
                const ui = makeUi(["pick_child", null, "cancel"]);
                try {
                    await runLoadPlanCommand(["epic"], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: ui.uiAPI,
                        editor: ui.editor,
                    });
                    assertEquals(
                        ui.promptOptions[0].some(({ value }) => value === "integration_gate"),
                        false,
                    );
                    assertEquals(
                        ui.promptOptions[1].some(({ value }) => value === "epic/child"),
                        true,
                    );
                    assertStringIncludes(ui.messages.join("\n"), "0 RunWield verified / 0 User Verified");
                } finally {
                    runtime.closeAllSessions();
                }

                assertEquals(await readEpicDeliveryState(projectRoot, "epic"), null);
                const reconciled = await reconcileEpicDelivery(projectRoot, "epic");
                assertEquals(reconciled.state, null);
                assertEquals(reconciled.gateReady, false);
                const { hostedSession } = gateSession();
                const agentCalls: ReviewerCall[] = [];
                const checkCwds: string[] = [];
                try {
                    const gate = await runHostedEpicIntegrationGate({
                        hostedSession,
                        projectRoot,
                        epicPlanName: "epic",
                        semanticReviewPort: scriptedReviewer({ approved: true }, agentCalls),
                        localCIPort: scriptedChecks(PASSING_CHECKS, checkCwds),
                    });
                    assertEquals(gate.kind, "not_ready");
                    assertEquals(agentCalls, []);
                    assertEquals(checkCwds, []);
                } finally {
                    hostedSession.dispose();
                }
                assertEquals((await docs.load("epic"))?.revision, beforeEpic?.revision);
                assertEquals((await docs.load("epic/child"))?.revision, beforeChild?.revision);
                assertEquals(await git(projectRoot, ["rev-parse", branch]), foreignHead);
                assertEquals(await git(projectRoot, ["show", `${branch}:docs/plans/epic/child.md`]), foreignText);
            });
        });
    });
}

for (const scenario of [
    "foreign occupant",
    "owned occupant",
    "new child",
    "archived rename",
    "anonymous occupant",
    "anonymous owned",
] as const) {
    test(`load-plan and gate check the selected retained family: ${scenario}`, async () => {
        await withRuntimeCommandFixture("runwield-epic-registered-gate-", async () => {
            const root = await recoverableArchiveFixture.checkout();
            await withRetainedPlanFixture(root, async () => {
                const epic = "epic";
                const name = "epic/registered";
                const branch = "epic/epic";
                const archivedRename = scenario === "archived rename";
                const anonymous = scenario === "anonymous occupant" || scenario === "anonymous owned";
                const conflict = scenario === "foreign occupant" || scenario === "anonymous occupant";
                const parent = {
                    classification: "PROJECT",
                    type: "epic",
                    status: "ready_for_work",
                    planId: "registered-family-epic",
                } as const;
                const child = {
                    planId: anonymous ? undefined : "registered-family-child",
                    parentPlan: epic,
                    status: "user_verified",
                    order: 1,
                } as const;
                await git(root, ["switch", "-c", branch]);
                await writePlan(root, epic, parent, "# Owned Epic requirements");
                if (scenario !== "new child") {
                    await writePlan(
                        root,
                        archivedRename ? "epic/renamed" : name,
                        scenario === "foreign occupant"
                            ? { ...child, parentPlan: "different-epic", planId: "foreign-occupant" }
                            : child,
                        "# Independently saved contents at the target path",
                    );
                }
                if (archivedRename) {
                    await writePlan(root, "epic/kept", {
                        ...child,
                        planId: "stable-kept-child",
                        order: 2,
                    });
                }
                await git(root, ["add", "docs/plans"]);
                await git(root, ["commit", "-m", "Publish the target family"]);
                const targetHead = await git(root, ["rev-parse", "HEAD"]);
                await git(root, ["switch", "-"]);
                await writePlan(root, epic, parent, "# Current saved Epic");
                const primary = checkoutPlanDocuments.open(root);
                const original = await primary.load(epic);
                assertEquals(await primary.load(name), null);
                let savedPath: string;
                if (anonymous) {
                    savedPath = await seedPlan(root, name, "# A different anonymous local draft", {
                        classification: "PLANNED_CHANGE",
                        ...child,
                    });
                    if (scenario === "anonymous owned") {
                        const committed = await captureForegroundProcess("git", {
                            cwd: root,
                            args: ["show", `${branch}:docs/plans/${name}.md`],
                        });
                        assertEquals(committed.success, true);
                        await fsWriteFile(savedPath, committed.stdout);
                    }
                } else {
                    const worktree = join(root, "registered-checkout");
                    await git(root, ["worktree", "add", "-b", "registered-child-attempt", worktree]);
                    const binding = await projects.checkout.admit(worktree);
                    if (binding.kind !== "existing") throw new Error("The test worktree was not admitted.");
                    const storedName = archivedRename ? `archived/${name}` : name;
                    savedPath = await seedPlan(worktree, storedName, "# Authoritative registered child", {
                        classification: "PLANNED_CHANGE",
                        ...child,
                    });
                    await addEntry(root, {
                        id: "registered-family-attempt",
                        checkoutId: binding.identity.checkoutId,
                        path: worktree,
                        branch: "registered-child-attempt",
                        baseBranch: branch,
                        baseRef: `refs/heads/${branch}`,
                        baseCommit: targetHead,
                        planId: child.planId,
                        planName: name,
                        status: "active",
                        createdAt: "2026-01-01T00:00:00.000Z",
                        updatedAt: "2026-01-01T00:00:00.000Z",
                    });
                }
                const savedMarkdown = await fsReadFile(savedPath, "utf8");
                const state = await readEpicDeliveryState(root, epic);
                await setCustomSetting(
                    "worktree_setup_command",
                    "echo registered-family-gate-pause >&2; exit 7",
                    "project",
                    root,
                );
                const { runtime, sessionId } = await createRuntime(root);
                const ui = makeUi(["pick_child", null, "cancel"]);
                try {
                    await runLoadPlanCommand([epic], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                    assertEquals(
                        ui.promptOptions[0].some(({ value }) => value === "integration_gate"),
                        !conflict,
                        JSON.stringify({ state, messages: ui.messages }),
                    );
                    assertEquals(
                        ui.promptOptions[1].filter(({ value }) => value.startsWith("epic/")).map(({ value }) => value),
                        [archivedRename ? "epic/kept" : name],
                    );
                } finally {
                    runtime.closeAllSessions();
                }
                assertEquals((await primary.load(epic))?.revision, original?.revision);
                if (conflict) assertEquals(state, null);
                else
                    assertEquals(
                        state?.children.map(({ name, settled }) => [name, settled]),
                        [[archivedRename ? "epic/kept" : name, true]],
                    );

                const { hostedSession } = gateSession();
                const calls: ReviewerCall[] = [];
                const checkCwds: string[] = [];
                try {
                    const gate = await runHostedEpicIntegrationGate({
                        hostedSession,
                        projectRoot: root,
                        epicPlanName: epic,
                        semanticReviewPort: scriptedReviewer({ approved: true }, calls),
                        localCIPort: scriptedChecks(PASSING_CHECKS, checkCwds),
                    });
                    assertEquals(gate.kind, conflict ? "not_ready" : "paused");
                    if (gate.kind === "paused") assertStringIncludes(gate.reason, "registered-family-gate-pause");
                    assertEquals(calls, []);
                    assertEquals(checkCwds, []);
                } finally {
                    hostedSession.dispose();
                }
                assertEquals((await primary.load(epic))?.attrs.status, conflict ? "ready_for_work" : "implemented");
                assertEquals(await git(root, ["rev-parse", branch]), targetHead);
                assertEquals(await fsReadFile(savedPath, "utf8"), savedMarkdown);
            });
        });
    });
}

test("Approve for Later creates no execution segment", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "reviewed",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Reviewed",
                "affectedPaths: []",
                "status: approved",
                "---",
                "# reviewed",
                "",
            ].join("\n"),
        );
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async (request) => {
                const before = await checkoutPlanDocuments.open(projectRoot).load("reviewed");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "reviewed",
                    event: "review_approved",
                    currentStatus: before!.attrs.status,
                    expectedRevision: before!.revision,
                    details: { triageMeta: before!.attrs },
                });
                const plan = await checkoutPlanDocuments.open(projectRoot).load("reviewed");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: plan?.revision,
                        planAttrs: plan?.attrs,
                        interactionType: request.type,
                    },
                };
            },
        });
        const ui = makeUi(["review"]);
        try {
            await runLoadPlanCommand(["reviewed"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("reviewed"))?.attrs.status,
                "ready_for_work",
                ui.messages.join("\n"),
            );
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            assertStringIncludes(ui.messages.join("\n"), "Plan saved. Resume later");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review from draft approves for later without a planning turn", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "direct-draft",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Direct draft",
                "affectedPaths: []",
                "status: draft",
                "---",
                "# direct-draft",
                "",
            ].join("\n"),
        );
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                const beforeReview = await checkoutPlanDocuments.open(projectRoot).load("direct-draft");
                if (!beforeReview) throw new Error("Fixture Plan disappeared before direct review");
                assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext?.planName, undefined);
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-draft",
                    event: "review_approved",
                    currentStatus: beforeReview.attrs.status,
                    expectedRevision: beforeReview.revision,
                    details: { triageMeta: beforeReview.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("direct-draft");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["review"]);
        try {
            await runLoadPlanCommand(["direct-draft"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-draft"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            assertEquals(runtime.getEffectiveAgentName(sessionId), "planner");
            assertEquals(
                ui.promptOptions[0].some((option) => option.value === "review" && option.label === "Review plan"),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review never starts work from a different revision after approval", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        const planName = "direct-run-replaced";
        await writePlan(projectRoot, planName, { status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async (request) => {
                if (request.type !== "plan_review") return { outcome: "canceled" };
                const displayedVersion = request._meta?.displayedVersion;
                const lifecycle = checkoutPlanLifecycle.open(projectRoot);
                const store = checkoutPlanStore.open(projectRoot);
                if (!displayedVersion || !lifecycle || !store) throw new Error("Fixture Plan review is unavailable.");
                const decision = await lifecycle.applyEvent(displayedVersion.planId, {
                    displayedVersion,
                    event: "review_approved",
                    approvalAction: "run",
                    executionAgent: "engineer",
                    collaborationRecommendation: "autonomous",
                });
                if (!decision.approved || !decision.revision) throw new Error("Approval did not commit.");
                await store.editBody(displayedVersion.planId, {
                    expectedRevision: decision.revision,
                    body: "# New edits after approval\n",
                });
                return { outcome: "accepted", _meta: { ...decision } };
            },
        });
        const ui = makeUi(["review"]);
        try {
            await runLoadPlanCommand([planName], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertStringIncludes(
                ui.messages.join("\n"),
                "Plan approval was saved. Its reviewed revision is unavailable.",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load(planName))?.body,
                "# New edits after approval\n",
            );
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            assertEquals(runtime.getEffectiveAgentName(sessionId), "planner");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review Run keeps the readiness generation across affected-path confirmation", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        const planName = "run-confirmation";
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        await fsWriteFile(join(projectRoot, "affected.ts"), "export {};\n");
        await git(projectRoot, ["add", "affected.ts"]);
        const commit = await captureForegroundProcess("git", {
            cwd: projectRoot,
            args: ["commit", "-m", "Edit the affected path"],
            env: { GIT_COMMITTER_DATE: "2037-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2037-01-01T00:00:00Z" },
        });
        assertEquals(commit.success, true);
        await writePlan(projectRoot, planName, { status: "draft", affectedPaths: ["affected.ts"] });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const lifecycle = checkoutPlanLifecycle.open(projectRoot);
        const store = checkoutPlanStore.open(projectRoot);
        if (!lifecycle || !store) throw new Error("Fixture Plan Store is unavailable.");
        const run = {
            event: "review_approved" as const,
            approvalAction: "run" as const,
            executionAgent: "engineer" as const,
            collaborationRecommendation: "autonomous" as const,
        };
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async (request) => {
                const displayedVersion = request._meta?.displayedVersion;
                if (!displayedVersion) return { outcome: "canceled" };
                const decision = await lifecycle.applyEvent(displayedVersion.planId, { ...run, displayedVersion });
                return { outcome: "accepted", _meta: { ...decision } };
            },
        });
        const ui = makeUi(["review"]);
        const savedPrompt = ui.uiAPI.promptSelect;
        let confirmation = false;
        ui.uiAPI.promptSelect = async (title, options) => {
            if (!title.startsWith("Proceed with execution")) return await savedPrompt(title, options);
            confirmation = true;
            const ready = await checkoutPlanDocuments.open(projectRoot).load(planName);
            const planId = plans.identity.parse(ready?.attrs.planId);
            if (!ready || !planId) throw new Error("Fixture readiness was unavailable.");
            assertEquals(ready.attrs.status, "ready_for_work");
            await store.editBody(planId, { body: "# Independently reapproved\n", expectedRevision: ready.revision });
            const { displayedVersion } = await preparePlanReviewVersion(projectRoot, planName, ready.path);
            const approval = await lifecycle.applyEvent(planId, { ...run, displayedVersion });
            if (!approval.revision) throw new Error("Fixture reapproval did not commit.");
            const secondReady = await lifecycle.applyEvent(planId, {
                event: "readiness_passed",
                expectedRevision: approval.revision,
            });
            assertEquals(secondReady.revision === ready.revision, false);
            return "proceed";
        };
        try {
            await runLoadPlanCommand([planName], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            assertEquals(confirmation, true);
            assertStringIncludes(
                ui.messages.join("\n"),
                "Plan approval was saved. Its reviewed revision is unavailable.",
            );
            const saved = await checkoutPlanDocuments.open(projectRoot).load(planName);
            assertEquals(saved?.body, "# Independently reapproved\n");
            assertEquals(saved?.attrs.status, "ready_for_work");
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan sends an approved Sequence child back to Planner despite the pending Run", async () => {
    await withRuntimeCommandFixture(
        "sequence-send-back-to-planner-",
        async ({ projectRoot, setModelResponseFactory }) => {
            const parent = "send-back-sequence";
            const child = `${parent}/first`;
            await writePlan(projectRoot, parent, { classification: "PROJECT", type: "sequence", status: "draft" });
            await writePlan(projectRoot, child, {
                parentPlan: parent,
                order: 1,
                status: "draft",
                executionAgent: "engineer",
                collaborationRecommendation: "autonomous",
            });
            const documents = await prepareSequenceReviewPresentation(projectRoot, parent);
            const displayed = await prepareSequenceReviewVersion(projectRoot, parent, documents);
            const accepted = await checkoutPlanReview.applySequence(projectRoot, displayed, {
                approved: true,
                approvalAction: "run",
                documents: documents.map(({ planId, plan }) => ({ planId, plan })),
            });
            const approval = accepted.sequence?.approvalReference;
            if (!approval) throw new Error("The fixture did not retain its Sequence approval.");
            const pending = await checkoutPlanReview.recoverNativeSequenceHandoff(projectRoot, approval.planId, parent);
            assertEquals(pending?.sequence?.approvalReference, approval);

            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["planner_re_review"]);
            let modelTurns = 0;
            let openedReview = 0;
            let statusAtPlanner: string | undefined;
            let conversation = "";
            let instructions = "";
            setModelResponseFactory(async (context) => {
                modelTurns++;
                statusAtPlanner = (await checkoutPlanDocuments.open(projectRoot).load(child))?.attrs.status;
                conversation = JSON.stringify(context.messages);
                instructions = getCurrentSystemPrompt(context.messages);
                return fauxAssistantMessage(fauxText("I will revise the first child before asking for approval."));
            });
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction() {
                    openedReview++;
                    return { outcome: "canceled" };
                },
            });
            try {
                await runLoadPlanCommand([child], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals(
                    ui.promptOptions[0].find(({ value }) => value === "planner_re_review")?.label,
                    "Send back to Planner for re-review",
                );
                assertEquals(modelTurns, 1, ui.messages.join(" | "));
                assertStringIncludes(instructions, "You are the Planner");
                assertStringIncludes(conversation, `docs/plans/${child}.md`);
                assertStringIncludes(conversation, "Planner re-review before execution");
                assertEquals(statusAtPlanner, "draft");
                assertEquals(openedReview, 0);
                assertEquals(
                    await checkoutPlanAccess.readExecutionAttemptId(projectRoot, documents[1].planId),
                    undefined,
                );
                assertEquals(
                    await checkoutPlanApproval.readSequenceApprovalByReference(projectRoot, approval),
                    undefined,
                );
                assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        },
    );
});

test("load-plan rejects a replayed Sequence Run after the first child is edited and approved again", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        const planName = "direct-sequence-replaced";
        await writePlan(projectRoot, planName, {
            classification: "PROJECT",
            type: "sequence",
            status: "ready_for_work",
        });
        await writePlan(projectRoot, `${planName}/child`, { status: "draft", parentPlan: planName, order: 1 });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["review"]);
        const newerBody = "# New child edits approved separately\n";
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async (request) => {
                if (request.type !== "plan_review") return { outcome: "canceled" };
                const displayedVersion = request._meta?.displayedVersion;
                const documents = request._meta?.sequenceDocuments;
                const store = checkoutPlanStore.open(projectRoot);
                if (!displayedVersion || !documents || !store)
                    throw new Error("Fixture Sequence review is unavailable.");
                const sequenceDecision = {
                    approved: true,
                    approvalAction: "run" as const,
                    documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                };
                const childId = plans.identity.parse(documents[1].planId);
                const lifecycle = checkoutPlanLifecycle.open(projectRoot);
                if (!lifecycle || !childId) throw new Error("Fixture Sequence child is unavailable.");
                const original = await lifecycle.applyEvent(displayedVersion.planId, {
                    ...sequenceDecision,
                    event: "review_approved",
                    displayedVersion,
                });
                assertEquals(original.approved, true);
                const ready = await store.read(childId);
                await store.editBody(childId, { body: newerBody, expectedRevision: ready.revision });
                const revised = await prepareSequenceReviewPresentation(projectRoot, planName);
                const version = await prepareSequenceReviewVersion(projectRoot, planName, revised);
                const newer = await lifecycle.applyEvent(version.planId, {
                    ...sequenceDecision,
                    event: "review_approved",
                    displayedVersion: version,
                    documents: revised.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
                });
                assertEquals(newer.approved, true);
                assertEquals((await store.read(childId)).revision === ready.revision, false);
                return { outcome: "accepted", _meta: { sequenceDecision } };
            },
        });
        try {
            await runLoadPlanCommand([planName], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
            assertStringIncludes(
                ui.messages.join("\n"),
                "Plan approval was saved. Its reviewed revision is unavailable.",
            );
            const child = await checkoutPlanDocuments.open(projectRoot).load(`${planName}/child`);
            assertEquals(child?.body, newerBody);
            assertEquals(child?.attrs.status, "ready_for_work");
            if (!child?.attrs.planId) throw new Error("Fixture Sequence child is unavailable.");
            assertEquals(await checkoutPlanAccess.readExecutionAttemptId(projectRoot, child.attrs.planId), undefined);
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }
    });
});

for (const status of ["draft", "feedback", "approved", "ready_for_work"] as const) {
    test(`direct review menu is available for ${status} without custom shell checks`, async () => {
        await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
            await writePlan(projectRoot, "review-without-checks", { status: status === "feedback" ? "draft" : status });
            // Legacy feedback is canonicalized to draft before package authoring.
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["cancel"]);
            try {
                await runLoadPlanCommand(["review-without-checks"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });

                assertEquals(
                    ui.promptOptions[0].some((option) => option.value === "review"),
                    true,
                );
                const continuation = status === "draft" || status === "feedback" ? "resume" : "proceed";
                assertEquals(
                    ui.promptOptions[0].some((option) => option.value === continuation),
                    true,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("review-without-checks"))?.attrs.status,
                    status === "feedback" ? "draft" : status,
                );
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("direct review from draft can approve and start execution", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelMessages }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "direct-run",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Direct run",
                "affectedPaths: []",
                "status: draft",
                "---",
                "# direct-run",
                "",
            ].join("\n"),
        );
        setModelMessages([fauxAssistantMessage(fauxToolCall("task_completed", { message: "- direct run complete" }))]);
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async (request) => {
                if (
                    request.type === "select" &&
                    request.options?.some((option) => option.value === "proceed") === true
                ) {
                    return { outcome: "selected", value: "proceed" };
                }
                const beforeReview = await checkoutPlanDocuments.open(projectRoot).load("direct-run");
                if (!beforeReview) throw new Error("Fixture Plan disappeared before direct review");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-run",
                    event: "review_approved",
                    currentStatus: beforeReview.attrs.status,
                    expectedRevision: beforeReview.revision,
                    details: { triageMeta: beforeReview.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("direct-run");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "run",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["review", "proceed"]);
        try {
            await runLoadPlanCommand(["direct-run"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-run"))?.attrs.executionMode,
                "non_git_in_place",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-run"))?.attrs.status === "draft",
                false,
            );
            assertEquals(
                ui.promptOptions[0].some((option) => option.value === "review" && option.label === "Review plan"),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review from feedback can send feedback back through Planner", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelMessages }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "direct-feedback",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Direct feedback",
                "affectedPaths: []",
                "status: feedback",
                "---",
                "# direct-feedback",
                "",
            ].join("\n"),
        );
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("plan_written", {
                    planName: "direct-feedback",
                }),
            ),
        ]);
        const { runtime, sessionId } = await createRuntime(projectRoot);
        let reviewCount = 0;
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                reviewCount += 1;
                const plan = await checkoutPlanDocuments.open(projectRoot).load("direct-feedback");
                if (!plan) throw new Error("Fixture Plan disappeared before review");
                if (reviewCount === 1) {
                    await recordPlanEvent({
                        cwd: projectRoot,
                        planName: "direct-feedback",
                        event: "review_feedback",
                        currentStatus: plan.attrs.status,
                        expectedRevision: plan.revision,
                        details: { triageMeta: plan.attrs },
                    });
                    return {
                        outcome: "accepted",
                        _meta: {
                            approved: false,
                            feedback: "Revise the Plan directly.",
                            images: [{ base64: "aW1hZ2U=", mimeType: "image/png" }],
                        },
                    };
                }
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-feedback",
                    event: "review_approved",
                    currentStatus: plan.attrs.status,
                    expectedRevision: plan.revision,
                    details: { triageMeta: plan.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("direct-feedback");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["review"]);
        try {
            await runLoadPlanCommand(["direct-feedback"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(reviewCount, 2);
            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-feedback"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext?.planName, "direct-feedback");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review from ready_for_work reopens review and approves for later", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelResponseFactory }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "direct-ready",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Direct ready",
                "affectedPaths: []",
                "status: ready_for_work",
                "---",
                "# direct-ready",
                "",
            ].join("\n"),
        );
        let modelTurns = 0;
        setModelResponseFactory(() => {
            modelTurns++;
            return fauxAssistantMessage(fauxText("Unexpected planning turn"));
        });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                const readyPlan = await checkoutPlanDocuments.open(projectRoot).load("direct-ready");
                if (!readyPlan) throw new Error("Fixture Plan disappeared before review");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-ready",
                    event: "review_reopened",
                    currentStatus: readyPlan.attrs.status,
                    expectedRevision: readyPlan.revision,
                    details: { triageMeta: readyPlan.attrs },
                });
                const reopenedPlan = await checkoutPlanDocuments.open(projectRoot).load("direct-ready");
                if (!reopenedPlan) throw new Error("Fixture Plan disappeared after reopen");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-ready",
                    event: "review_approved",
                    currentStatus: reopenedPlan.attrs.status,
                    expectedRevision: reopenedPlan.revision,
                    details: { triageMeta: reopenedPlan.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("direct-ready");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["review"]);
        try {
            await runLoadPlanCommand(["direct-ready"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-ready"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(modelTurns, 0);
            assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
            assertEquals(
                ui.promptOptions[0].some((option) => option.value === "review" && option.label === "Review plan"),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("direct review menu is omitted when a draft has an invalid execution policy", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await seedPlan(
            projectRoot,
            "invalid-policy-draft",
            [
                "---",
                "classification: PLANNED_CHANGE",
                "complexity: LOW",
                "summary: Invalid policy draft",
                "affectedPaths: []",
                "status: draft",
                "executionAgent: architect",
                "collaborationRecommendation: autonomous",
                "---",
                "# Invalid policy draft",
                "",
            ].join("\n"),
        );
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["cancel"]);
        try {
            await runLoadPlanCommand(["invalid-policy-draft"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                ui.promptOptions[0].some((option) => option.value === "review"),
                false,
            );
            assertEquals(
                ui.promptOptions[0].some((option) => option.value === "resume"),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

for (const status of ["draft", "approved", "ready_for_work"] as const) {
    test(`${status} Epic menu separates direct review from draft planning`, async () => {
        await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
            await writePlan(projectRoot, "epic-menu", { classification: "PROJECT", status });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["cancel"]);
            try {
                await runLoadPlanCommand(["epic-menu"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });

                const options = ui.promptOptions[0];
                assertEquals(
                    options.filter((option) => option.value === "direct_review"),
                    [{ value: "direct_review", label: "Open Epic review" }],
                );
                assertEquals(
                    options.filter((option) => option.value === "review"),
                    status === "draft" ? [{ value: "review", label: "Resume planning with Architect" }] : [],
                );
                assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic-menu"))?.attrs.status, status);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("direct review on a PROJECT Epic approves and slices", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelMessages }) => {
        await writePlan(projectRoot, "direct-epic", { classification: "PROJECT", status: "draft" });
        setModelMessages([fauxAssistantMessage(fauxToolCall("task_completed", { message: "- sliced" }))]);
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                const beforeReview = await checkoutPlanDocuments.open(projectRoot).load("direct-epic");
                if (!beforeReview) throw new Error("Fixture Epic disappeared before direct review");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "direct-epic",
                    event: "review_approved",
                    currentStatus: beforeReview.attrs.status,
                    expectedRevision: beforeReview.revision,
                    details: { triageMeta: beforeReview.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("direct-epic");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "decompose",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["direct_review"]);
        try {
            await runLoadPlanCommand(["direct-epic"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("direct-epic"))?.attrs.status,
                "ready_for_decomposition",
            );
            assertEquals(
                ui.promptOptions[0].some(
                    (option) => option.value === "direct_review" && option.label === "Open Epic review",
                ),
                true,
            );
            assertEquals(
                ui.promptOptions[0].some(
                    (option) => option.value === "review" && option.label === "Resume planning with Architect",
                ),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan runs the real Planner and plan_written machinery against the faux model boundary", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelMessages }) => {
        await writePlan(projectRoot, "planned", { status: "draft" });
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("plan_written", {
                    planName: "planned",
                }),
            ),
        ]);
        const { runtime, sessionId } = await createRuntime(projectRoot);
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                const beforeReview = await checkoutPlanDocuments.open(projectRoot).load("planned");
                if (!beforeReview) throw new Error("Fixture Plan disappeared before review");
                await recordPlanEvent({
                    cwd: projectRoot,
                    planName: "planned",
                    event: "review_approved",
                    currentStatus: beforeReview.attrs.status,
                    expectedRevision: beforeReview.revision,
                    details: { triageMeta: beforeReview.attrs },
                });
                const approved = await checkoutPlanDocuments.open(projectRoot).load("planned");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: approved?.revision,
                        planAttrs: approved?.attrs,
                    },
                };
            },
        });
        const ui = makeUi(["resume"]);
        try {
            await runLoadPlanCommand(["planned"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals(
                (await checkoutPlanDocuments.open(projectRoot).load("planned"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "planner");
            // The resumed Planner turn records the Plan it was opened on, so a
            // compaction mid-draft still has a pointer back to the file.
            assertEquals(runtime.getSessionSnapshot(sessionId)?.workflowContext?.planName, "planned");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan uses real Git history and cancels stale affected-path execution", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        await fsWriteFile(`${projectRoot}/app.ts`, "export const value = 1;\n");
        await writePlan(projectRoot, "stale", {
            status: "ready_for_work",
            affectedPaths: ["app.ts"],
            updatedAt: "2020-01-01T00:00:00.000Z",
        });
        await git(projectRoot, ["add", "."]);
        await git(projectRoot, ["commit", "-m", "fixture baseline"]);
        await fsWriteFile(`${projectRoot}/app.ts`, "export const value = 2;\n");
        await git(projectRoot, ["add", "app.ts"]);
        await git(projectRoot, ["commit", "-m", "change affected path"]);

        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["proceed", "cancel"]);
        try {
            await runLoadPlanCommand(["stale"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("stale"))?.attrs.status, "ready_for_work");
            assertStringIncludes(ui.messages.join("\n"), "touched affected paths");
            assertStringIncludes(ui.messages.join("\n"), "Execution canceled");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan blocks a child Plan while its real parent Epic is on hold", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "on_hold", heldFromStatus: "draft" });
        await writePlan(projectRoot, "epic/child", { status: "draft", parentPlan: "epic" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["cancel"]);
        try {
            await runLoadPlanCommand(["epic/child"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/child"))?.attrs.status, "draft");
            assertStringIncludes(ui.messages.join("\n"), 'Parent Epic "epic" is on hold');
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan recursively loads a real child selected from an Epic", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "ready_for_work" });
        await writePlan(projectRoot, "epic/child", { status: "draft", parentPlan: "epic", order: 1 });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["pick_child", "epic/child", "load", "cancel"]);
        try {
            await runLoadPlanCommand(["epic"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertStringIncludes(ui.messages.join("\n"), "Plan loaded: epic/child");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/child"))?.attrs.status, "draft");
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan adopts a plain Markdown file into the real Plan catalogue", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await fsMkdir(`${projectRoot}/docs/plans`, { recursive: true });
        await fsWriteFile(`${projectRoot}/docs/plans/external.md`, "# External Plan\n\nKeep this body.\n");
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["cancel"]);
        try {
            await runLoadPlanCommand([`${projectRoot}/docs/plans/external.md`], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            const plan = await checkoutPlanDocuments.open(projectRoot).load("external");
            assertEquals(plan?.attrs.status, "draft");
            assertEquals(typeof plan?.attrs.planId, "string");
            assertStringIncludes(plan?.body || "", "Keep this body.");
            assertEquals(
                (await fsReadFile(`${projectRoot}/docs/plans/external.md`, "utf8")).includes("Keep this body."),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan recovery rejects replaced worktree registry evidence before mutation", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        return await withRetainedPlanFixture(projectRoot, async () => {
            const worktreePath = `${projectRoot}-failed-worktree`;
            const worktreeBranch = "worktree/failed-worktree-old";
            await writePlan(projectRoot, "failed-worktree", {
                status: "failed",
                planId: "plan-failed-worktree",
                executionMode: "worktree",
                worktreeId: "wt-old",
                worktreePath,
                worktreeBranch,
                worktreeBaseBranch: "main",
                worktreeStatus: "active",
                failureReason: "Fixture execution stopped",
            });
            await git(projectRoot, ["init", "-b", "main"]);
            await git(projectRoot, ["config", "user.email", "runwield@example.test"]);
            await git(projectRoot, ["config", "user.name", "RunWield Test"]);
            await git(projectRoot, ["add", "docs/plans/failed-worktree.md"]);
            await git(projectRoot, ["commit", "-m", "seed failed worktree Plan"]);
            const baseCommit = await git(projectRoot, ["rev-parse", "HEAD"]);
            await git(projectRoot, ["worktree", "add", "-b", worktreeBranch, worktreePath, "HEAD"]);
            try {
                await addEntry(projectRoot, {
                    id: "wt-old",
                    planName: "failed-worktree",
                    planId: "plan-failed-worktree",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    baseCommit,
                    branch: worktreeBranch,
                    path: worktreePath,
                    status: "active",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                });
                await checkoutWorkflowPreparation.prepareWorkflow(projectRoot, "failed-worktree");
                const evidence = await loadPlanActionEvidence(projectRoot, "plan-failed-worktree");
                if (evidence.kind !== "success") throw new Error(evidence.message);
                // Replace the actual attempt, not a retired Plan front-matter pointer.
                const old = await findById(projectRoot, "wt-old");
                if (!old) throw new Error("fixture attempt disappeared");
                await removeEntry(projectRoot, "wt-old");
                await addEntry(projectRoot, { ...old, id: "wt-new" });

                const result = await executePlanAction(projectRoot, {
                    planId: "plan-failed-worktree",
                    expectedRevision: evidence.evidence.revision,
                    expectedStatus: evidence.evidence.status,
                    expectedWorktree: evidence.evidence.worktree,
                    action: "reset_to_draft",
                });

                assertEquals(result.kind, "recovery_required");
                assertEquals(
                    (await checkoutPlanDocuments.open(worktreePath).load("failed-worktree"))?.attrs.status,
                    "failed",
                );
            } finally {
                await git(projectRoot, ["worktree", "remove", "--force", worktreePath]).catch(() => {});
            }
        });
    });
});

for (const action of ["abandon", "reset"] as const) {
    test(`load-plan ${action} leaves a same-name replacement untouched if the attempt changes during confirmation`, async () => {
        await withRuntimeCommandFixture("runwield-imported-recovery-replaced-", async ({ projectRoot }) => {
            const fixture = await prepareImportedFollowUpPlan(projectRoot);
            const original = await findById(projectRoot, "follow-up-worktree");
            assertExists(original);
            const replacement = { ...original, id: "replacement-attempt" };
            const before = await checkoutPlanDocuments.open(projectRoot).resolve(fixture.planName);
            const refs = await git(projectRoot, ["show-ref"]);
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi([action, "confirm", "cancel"]);
            const promptSelect = ui.uiAPI.promptSelect;
            ui.uiAPI.promptSelect = async (title, options) => {
                if (options.some(({ value }) => value === "confirm")) {
                    await pruneEntry(projectRoot, original.id);
                    await addEntry(projectRoot, replacement);
                }
                return await promptSelect(title, options);
            };
            try {
                await runLoadPlanCommand([fixture.planName], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertStringIncludes(ui.messages.join("\n"), "The confirmed recovery attempt changed.");
                assertEquals(await pathExists(fixture.worktreePath), true);
                assertEquals(await git(projectRoot, ["show-ref"]), refs);
                assertEquals(await findById(projectRoot, replacement.id), replacement);
                assertEquals(await findById(projectRoot, original.id), null);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).resolve(fixture.planName)).revision,
                    before.revision,
                );
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("load-plan enters real recovery for a failed Plan and cancellation preserves it", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "failed", {
            status: "failed",
            failureReason: "Fixture execution stopped",
            executionMode: "non_git_in_place",
        });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["inspect", "cancel"]);
        try {
            await runLoadPlanCommand(["failed"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("failed"))?.attrs.status, "failed");
            assertEquals(ui.prompts.filter((prompt) => prompt === "Plan recovery (failed):").length, 2);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan hold recovery exits after one prompt and puts the failed Plan on hold", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "failed-hold", {
            status: "failed",
            failureReason: "Fixture execution stopped",
            executionMode: "non_git_in_place",
        });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["hold"]);
        try {
            await runLoadPlanCommand(["failed-hold"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });

            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("failed-hold"))?.attrs.status, "on_hold");
            assertEquals(ui.prompts.filter((prompt) => prompt === "Plan recovery (failed):").length, 1);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

/**
 * The durable evidence for a managed Session: its committed generation and the
 * transcript byte length/terminal entry/digest that generation pins. A rename
 * hydrates the Session and publishes a new generation, so any hidden hydrating
 * mutation shows up here even when the visible name does not change.
 */
interface SessionDurableEvidence {
    name: string | null;
    generation: number | null;
    byteLength: number | null;
    terminalEntryId: string | null;
    digestHex: string | null;
}

function captureSessionDurableEvidence(runtime: SessionRuntime, sessionId: string): SessionDurableEvidence {
    const snapshot = runtime.getSessionSnapshot(sessionId);
    if (!snapshot) throw new Error("load-plan fixture Session disappeared");
    const runwieldSessionId = snapshot.managed?.runwieldSessionId;
    if (!runwieldSessionId) throw new Error("load-plan fixture Session is not managed");
    const store = openFileSessionStore();
    try {
        const control = store.inspectSessionActivation(runwieldSessionId);
        return {
            name: snapshot.name,
            generation: control.generation?.generation ?? null,
            byteLength: control.generation?.byteLength ?? null,
            terminalEntryId: control.generation?.terminalEntryId ?? null,
            digestHex: control.generation?.digestHex ?? null,
        };
    } finally {
        store.close();
    }
}

/**
 * Give the fixture Session one real committed turn. The Plan's acceptance
 * scenario is a long persisted Session; a turn-less Session would let the
 * post-command agent restore hide its own first hydration inside the evidence
 * being measured. With a committed turn behind it, View/Cancel must leave the
 * committed evidence byte-for-byte unchanged.
 */
async function warmSessionTurn(
    runtime: SessionRuntime,
    sessionId: string,
    setModelResponseFactory: (factory: FauxResponseFactory) => void,
): Promise<void> {
    setModelResponseFactory(() => fauxAssistantMessage(fauxText("Warm turn reply.")));
    await runtime.promptSession(sessionId, { initialRequest: "Warm the persisted Session." });
}

/**
 * Wrap the standard fixture UI so that every time the first post-selection
 * action menu opens, the Session's committed durable evidence is captured before
 * the scripted selection is returned. The menu boundary is where the user sees
 * their next choice, so evidence captured there proves everything that happened
 * before it did not mutate the Session.
 */
function makeUiCapturingActionMenu(
    selections: Array<string | null>,
    capture: () => SessionDurableEvidence,
): LoadPlanUiFixture & { menuEvidence: SessionDurableEvidence[] } {
    const ui = makeUi(selections);
    const menuEvidence: SessionDurableEvidence[] = [];
    const originalPromptSelect = ui.uiAPI.promptSelect;
    ui.uiAPI.promptSelect = (title: string, options: SelectOption[]) => {
        if (title === "What would you like to do?") menuEvidence.push(capture());
        return originalPromptSelect(title, options);
    };
    return { ...ui, menuEvidence };
}

test("load-plan selecting and canceling a draft Plan leaves the Session durable evidence untouched", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelResponseFactory }) => {
        await writePlan(projectRoot, "untouched-draft", { status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        await warmSessionTurn(runtime, sessionId, setModelResponseFactory);
        const before = captureSessionDurableEvidence(runtime, sessionId);
        const ui = makeUiCapturingActionMenu(["untouched-draft", "cancel"], () =>
            captureSessionDurableEvidence(runtime, sessionId),
        );
        try {
            await runLoadPlanCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            // The Plan was chosen in the picker; the first post-selection menu is
            // the second prompt.
            assertEquals(ui.prompts[0], "Load plan:");
            assertEquals(ui.prompts[1], "What would you like to do?");
            // That menu opened exactly once, and at that boundary the Session had
            // not been hydrated, renamed, or republished.
            assertEquals(ui.menuEvidence.length, 1);
            assertEquals(ui.menuEvidence[0], before);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan viewing then canceling a draft Plan leaves the Session durable evidence untouched", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelResponseFactory }) => {
        await writePlan(projectRoot, "viewed-draft", { status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        await warmSessionTurn(runtime, sessionId, setModelResponseFactory);
        const before = captureSessionDurableEvidence(runtime, sessionId);
        const ui = makeUiCapturingActionMenu(["viewed-draft", "view", "cancel"], () =>
            captureSessionDurableEvidence(runtime, sessionId),
        );
        try {
            await runLoadPlanCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            assertEquals(ui.prompts[0], "Load plan:");
            // The second prompt and the re-prompt after View both see the same
            // committed evidence: viewing never hydrates or renames the Session.
            assertEquals(ui.menuEvidence.length, 2);
            assertEquals(ui.menuEvidence[0], before);
            assertEquals(ui.menuEvidence[1], before);
            assertStringIncludes(ui.messages.join("\n"), "Plan loaded: viewed-draft");
            // After View then Cancel the command has returned: the Session name,
            // generation, transcript byte length, terminal entry, and digest are
            // all exactly as they were before Plan selection.
            assertEquals(captureSessionDurableEvidence(runtime, sessionId), before);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan resuming a draft Plan publishes exactly one Plan-named generation before Agent work", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot, setModelResponseFactory }) => {
        await writePlan(projectRoot, "resumed-draft", { status: "draft" });
        const { runtime, sessionId } = await createRuntime(projectRoot);
        await warmSessionTurn(runtime, sessionId, setModelResponseFactory);
        setModelResponseFactory(() =>
            fauxAssistantMessage(fauxToolCall("plan_written", { planName: "resumed-draft" })),
        );
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: async () => {
                const current = await checkoutPlanDocuments.open(projectRoot).load("resumed-draft");
                if (!current) throw new Error("Fixture Plan disappeared before review");
                return {
                    outcome: "accepted",
                    _meta: {
                        approved: true,
                        approvalAction: "later",
                        revision: current.revision,
                        planAttrs: current.attrs,
                    },
                };
            },
        });
        // Capture the committed evidence at every Agent-switch boundary. The
        // continuation must claim the Session before the switch that opens the
        // Planner: at that boundary exactly one new generation may exist, and
        // it must carry the Plan name.
        const switchEvidence: SessionDurableEvidence[] = [];
        const originalSwitchAgent = runtime.switchAgent.bind(runtime);
        runtime.switchAgent = (switchSessionId, options) => {
            if (switchSessionId === sessionId) {
                switchEvidence.push(captureSessionDurableEvidence(runtime, sessionId));
            }
            return originalSwitchAgent(switchSessionId, options);
        };
        const ui = makeUi(["resumed-draft", "resume"]);
        try {
            const before = captureSessionDurableEvidence(runtime, sessionId);
            await runLoadPlanCommand([], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            assertEquals(ui.prompts[0], "Load plan:");
            assertEquals(ui.prompts[1], "What would you like to do?");
            assertEquals(switchEvidence.length >= 1, true, "the Planner switch never ran");
            assertEquals(switchEvidence[0].name, "resumed-draft");
            assertEquals(switchEvidence[0].generation, (before.generation ?? 0) + 1);
            const after = captureSessionDurableEvidence(runtime, sessionId);
            assertEquals(after.name, "resumed-draft");
        } finally {
            runtime.switchAgent = originalSwitchAgent;
            runtime.closeAllSessions();
        }
    });
});

test("activateForPlan renames the Session exactly once across repeated continuation calls", async () => {
    await withRuntimeCommandFixture("runwield-load-plan-command-", async ({ projectRoot }) => {
        const { runtime, sessionId } = await createRuntime(projectRoot);
        try {
            const surface = createPlanSessionSurface(runtime, sessionId, {
                executePlan: () => Promise.resolve({ ok: true }),
                runPlanningAgent: () => Promise.resolve({ outcome: "no_call" }),
                runValidation: () => Promise.resolve({ ok: true }),
                runSlicerAgent: () => Promise.resolve({ ok: true }),
            });
            const baseline = captureSessionDurableEvidence(runtime, sessionId);
            await surface.activateForPlan("claimed-plan");
            const afterFirst = captureSessionDurableEvidence(runtime, sessionId);
            assertEquals(afterFirst.name, "claimed-plan");
            assertEquals(afterFirst.generation !== baseline.generation, true);
            // Menus can loop and call activateForPlan again; the durable rename must not repeat.
            await surface.activateForPlan("claimed-plan");
            await surface.activateForPlan("some-other-plan");
            const afterRepeat = captureSessionDurableEvidence(runtime, sessionId);
            assertEquals(afterRepeat, afterFirst);
        } finally {
            runtime.closeAllSessions();
        }
    });
});

test("load-plan abandon names a rescue branch and cleanup can be retried after merging it", async () => {
    await withRuntimeCommandFixture("runwield-discard-rescue-", async ({ projectRoot }) => {
        const attempt = await prepareImportedFollowUpPlan(projectRoot);
        await fsWriteFile(`${attempt.worktreePath}/rescue.txt`, "keep this work\n");
        await git(attempt.worktreePath, ["add", "rescue.txt"]);
        await git(attempt.worktreePath, ["commit", "-m", "unique work"]);
        const beforeHead = await git(projectRoot, ["rev-parse", "HEAD"]);
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["abandon", "confirm", null]);
        try {
            await runLoadPlanCommand([attempt.planName], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            assertStringIncludes(ui.messages.join("\n"), `Branch ${attempt.worktreeBranch} was kept for manual rescue`);
            assertEquals(await git(projectRoot, ["rev-parse", "HEAD"]), beforeHead);
            assertEquals(await git(projectRoot, ["branch", "--show-current"]), "main");
            assertEquals((await findById(projectRoot, "follow-up-worktree"))?.status, "abandoned");
            assertEquals(await git(projectRoot, ["show", `${attempt.worktreeBranch}:rescue.txt`]), "keep this work");
            await git(projectRoot, ["merge", "--ff-only", attempt.worktreeBranch]);
            const entry = await findById(projectRoot, "follow-up-worktree");
            if (!entry) throw new Error("rescue record missing");
            const results = [];
            for await (const result of discardWorktreeGitArtifacts({ projectRoot, ...entry })) results.push(result);
            assertEquals(results.at(-1)?.status, "complete");
            assertEquals(await git(projectRoot, ["branch", "--list", attempt.worktreeBranch]), "");
        } finally {
            runtime.closeAllSessions();
            await fsRm(attempt.worktreePath, { recursive: true }).catch(() => {});
        }
    });
});

for (const orders of [
    [2, 1],
    [undefined, 1],
    [1, 1],
]) {
    test(`Epic picker uses explicit order and readable child names ${JSON.stringify(orders)}`, async () => {
        await withRuntimeCommandFixture("runwield-child-picker-", async ({ projectRoot }) => {
            await writePlan(projectRoot, "long-parent-prefix", { classification: "PROJECT", status: "ready_for_work" });
            for (const [index, order] of orders.entries()) {
                await writePlan(projectRoot, `long-parent-prefix/${index === 0 ? "99-first" : "middle"}`, {
                    status: orders[0] === 2 && index === 1 ? "ready_for_work" : "draft",
                    parentPlan: "long-parent-prefix",
                    summary: index === 0 ? "first child" : "middle child",
                    ...(order === undefined ? {} : { order }),
                });
            }
            if (orders[0] === 2) {
                await writePlan(projectRoot, "long-parent-prefix/01-last", {
                    parentPlan: "long-parent-prefix",
                    order: 10,
                    summary: "Last child",
                    status: "failed",
                });
            }
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["pick_child", "long-parent-prefix/99-first", "view", "back", null, null]);
            try {
                await runLoadPlanCommand(["long-parent-prefix"], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: ui.uiAPI,
                    editor: ui.editor,
                });
                const options =
                    ui.promptOptions.find((items) =>
                        items.some((item) => item.value === "long-parent-prefix/99-first"),
                    ) || [];
                assertEquals(options.length > 0, true);
                const next = options.find((item) => item.value === "__next_child__");
                if (orders[0] === 2) {
                    assertStringIncludes(next?.label || "", "middle");
                    assertEquals(
                        options.filter((item) => item.value !== "__next_child__").map((item) => item.value),
                        ["long-parent-prefix/middle", "long-parent-prefix/99-first", "long-parent-prefix/01-last"],
                    );
                } else {
                    assertEquals(next, undefined);
                    assertStringIncludes(ui.messages.join("\n"), "order");
                }
                assertEquals(
                    options
                        .filter((item) => item.value !== "__next_child__")
                        .every((item) => !item.label.includes("long-parent-prefix/")),
                    true,
                );
                assertStringIncludes(ui.messages.join("\n"), "Planned Change: long-parent-prefix/99-first");
                if (orders[0] === 2) {
                    const last = await checkoutPlanDocuments.open(projectRoot).load("long-parent-prefix/01-last");
                    if (!last) throw new Error("Expected last child");
                    await seedPlanState(
                        projectRoot,
                        "long-parent-prefix/01-last",
                        { order: 0 },
                        {},
                        { expectedRevision: last.revision },
                    );
                    const reopened = makeUi(["pick_child", "long-parent-prefix/99-first", "view", "back", null, null]);
                    await runLoadPlanCommand(["long-parent-prefix"], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI: reopened.uiAPI,
                        editor: reopened.editor,
                    });
                    const reordered =
                        reopened.promptOptions.find((items) =>
                            items.some((item) => item.value === "long-parent-prefix/99-first"),
                        ) || [];
                    assertEquals(
                        reordered.filter((item) => item.value !== "__next_child__").map((item) => item.value),
                        ["long-parent-prefix/01-last", "long-parent-prefix/middle", "long-parent-prefix/99-first"],
                    );
                    assertStringIncludes(reopened.messages.join("\n"), "Planned Change: long-parent-prefix/99-first");
                }
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("Epic picker distinguishes nested child paths without repeating the Epic prefix", async () => {
    await withRuntimeCommandFixture("runwield-nested-child-picker-", async ({ projectRoot }) => {
        await writePlan(projectRoot, "long-parent-prefix", { classification: "PROJECT", status: "ready_for_work" });
        for (const area of ["frontend", "backend"]) {
            await writePlan(projectRoot, `long-parent-prefix/${area}/setup`, {
                status: "draft",
                parentPlan: "long-parent-prefix",
                order: 1,
                summary: "Setup",
            });
        }
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const ui = makeUi(["pick_child", null, null]);
        try {
            await runLoadPlanCommand(["long-parent-prefix"], {
                sessionRuntime: runtime,
                sessionId,
                uiAPI: ui.uiAPI,
                editor: ui.editor,
            });
            const options =
                ui.promptOptions.find((items) =>
                    items.some((item) => item.value === "long-parent-prefix/frontend/setup"),
                ) || [];
            const frontend = options.find((item) => item.value === "long-parent-prefix/frontend/setup");
            const backend = options.find((item) => item.value === "long-parent-prefix/backend/setup");
            assertStringIncludes(frontend?.label || "", "frontend/setup");
            assertStringIncludes(backend?.label || "", "backend/setup");
            assertEquals(frontend?.label === backend?.label, false);
            assertEquals(
                options.every((item) => !item.label.includes("long-parent-prefix/")),
                true,
            );
        } finally {
            runtime.closeAllSessions();
        }
    });
});

for (const status of ["ready_for_decomposition", "ready_for_work"] as const) {
    test(`Epic send-back from ${status} starts Architect on a draft without opening review`, async () => {
        await withRuntimeCommandFixture("epic-send-back-", async ({ projectRoot, setModelResponseFactory }) => {
            await writePlan(projectRoot, "epic", { classification: "PROJECT", status });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            let modelTurns = 0;
            let statusAtTurn = "";
            let agentAtTurn = "";
            let requestText = "";
            let systemPrompt = "";
            let reviewRequests = 0;
            setModelResponseFactory(async (context) => {
                modelTurns++;
                const snapshot = runtime.getSessionSnapshot(sessionId);
                agentAtTurn = snapshot?.activeAgent || "";
                statusAtTurn =
                    (await checkoutPlanDocuments.open(snapshot?.cwd || projectRoot).load("epic"))?.attrs.status || "";
                systemPrompt = getCurrentSystemPrompt(context.messages);
                requestText = JSON.stringify(context.messages);
                return fauxAssistantMessage(fauxText("Let us discuss the Epic architecture."));
            });
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction: () => {
                    reviewRequests++;
                    return Promise.resolve({ outcome: "canceled" });
                },
            });
            const ui = makeUi(["architect_re_review"]);
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals(modelTurns, 1);
                assertEquals(agentAtTurn, "architect");
                assertStringIncludes(systemPrompt, "You are the Architect");
                assertStringIncludes(requestText, "docs/plans/epic.md");
                assertStringIncludes(requestText, "Architect re-review before decomposition");
                assertStringIncludes(requestText, "No feedback was submitted");
                assertStringIncludes(requestText, "local review UI first");
                assertEquals(statusAtTurn, "draft");
                assertEquals(reviewRequests, 0);
                assertEquals(ui.prompts.length, 1);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "architect");
                assertEquals(
                    (
                        await checkoutPlanDocuments
                            .open(runtime.getSessionSnapshot(sessionId)?.cwd || projectRoot)
                            .load("epic")
                    )?.attrs.status,
                    "draft",
                );
                assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                assertEquals(
                    ui.promptOptions[0].find((option) => option.value === "architect_re_review")?.label,
                    "Send back to Architect for re-review",
                );
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

for (const approvalAction of ["later", "decompose"] as const) {
    test(`Epic send-back uses real plan_written and normal ${approvalAction} approval`, async () => {
        await withRuntimeCommandFixture(
            "epic-send-back-approval-",
            async ({ projectRoot, setModelResponseFactories }) => {
                await writePlan(projectRoot, "epic", { classification: "PROJECT", status: "ready_for_decomposition" });
                const { runtime, sessionId } = await createRuntime(projectRoot);
                const agents: string[] = [];
                let reviewCount = 0;
                setModelResponseFactories([
                    async () => {
                        agents.push(runtime.getSessionSnapshot(sessionId)?.activeAgent || "");
                        assertEquals(reviewCount, 0);
                        assertEquals(
                            (await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.status,
                            "draft",
                        );
                        return fauxAssistantMessage(fauxToolCall("plan_written", { planName: "epic" }));
                    },
                    () => {
                        agents.push(runtime.getSessionSnapshot(sessionId)?.activeAgent || "");
                        return fauxAssistantMessage(fauxText("Slicer discussion started."));
                    },
                ]);
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction: async () => {
                        reviewCount++;
                        const current = await checkoutPlanDocuments.open(projectRoot).load("epic");
                        if (!current) throw new Error("Epic missing before approval");
                        await recordPlanEvent({
                            cwd: projectRoot,
                            planName: "epic",
                            event: "review_approved",
                            currentStatus: current.attrs.status,
                            expectedRevision: current.revision,
                            details: { triageMeta: current.attrs },
                        });
                        const approved = await checkoutPlanDocuments.open(projectRoot).load("epic");
                        return {
                            outcome: "accepted",
                            _meta: {
                                approved: true,
                                approvalAction,
                                revision: approved?.revision,
                                planAttrs: approved?.attrs,
                            },
                        };
                    },
                });
                const ui = makeUi(["architect_re_review"]);
                try {
                    await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                    assertEquals(reviewCount, 1);
                    assertEquals(agents, approvalAction === "later" ? ["architect"] : ["architect", "slicer"]);
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.status,
                        "ready_for_decomposition",
                    );
                    assertEquals(runtime.getRuntimeActiveExecutionWorkflow(sessionId), null);
                } finally {
                    runtime.closeAllSessions();
                }
            },
        );
    });
}

test("Epic send-back preserves started child documents, attempts, dependencies, and branch history", async () => {
    await withRuntimeCommandFixture("epic-send-back-children-", async ({ projectRoot, setModelResponseFactory }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            await fsWriteFile(`${projectRoot}/.gitignore`, ".wld/internal/\n");
            await writePlan(projectRoot, "epic", {
                planId: "parent",
                classification: "PROJECT",
                status: "ready_for_work",
                targetBranch: "epic/epic",
            });
            await writePlan(
                projectRoot,
                "epic/started",
                { planId: "started", status: "in_progress", parentPlan: "epic", order: 1, targetBranch: "epic/epic" },
                "# Started child\n\nKeep this scope.\n",
            );
            await writePlan(projectRoot, "epic/next", {
                planId: "next",
                status: "ready_for_work",
                parentPlan: "epic",
                order: 2,
                dependencies: ["started"],
                targetBranch: "epic/epic",
            });
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Epic and children"]);
            await git(projectRoot, ["branch", "epic/epic"]);
            const attempt = await createTestWorktreeAttempt({
                projectRoot,
                planName: "epic/started",
                planId: "started",
                baseBranch: "epic/epic",
                baseRef: "epic/epic",
                attemptId: "started-attempt",
            });
            await fsWriteFile(`${attempt.path}/implementation.ts`, "export const childWork = true;\n");
            await git(attempt.path, ["add", "implementation.ts"]);
            await git(attempt.path, ["commit", "-m", "Started implementation"]);
            await fsWriteFile(`${attempt.path}/pending.txt`, "Uncommitted child work\n");
            const captureChildren = async () => ({
                started: await fsReadFile(`${projectRoot}/docs/plans/epic/started.md`, "utf8"),
                next: await fsReadFile(`${projectRoot}/docs/plans/epic/next.md`, "utf8"),
                authoritative: await fsReadFile(`${attempt.path}/docs/plans/epic/started.md`, "utf8"),
                record: await findById(projectRoot, attempt.id),
                branch: await git(projectRoot, ["rev-parse", "epic/epic"]),
                childHead: await git(attempt.path, ["rev-parse", "HEAD"]),
                pending: await fsReadFile(`${attempt.path}/pending.txt`, "utf8"),
            });
            const before = await captureChildren();
            const { runtime, sessionId } = await createRuntime(projectRoot);
            let statusAtTurn = "";
            let agentAtTurn = "";
            setModelResponseFactory(async () => {
                const snapshot = runtime.getSessionSnapshot(sessionId);
                statusAtTurn =
                    (await checkoutPlanDocuments.open(snapshot?.cwd || projectRoot).load("epic"))?.attrs.status || "";
                agentAtTurn = snapshot?.activeAgent || "";
                return fauxAssistantMessage(fauxText("Discuss the parent without changing its children."));
            });
            runtime.setInteractionAdapter(sessionId, {
                requestInteraction: () => {
                    throw new Error("Review opened before Architect submitted the Epic");
                },
            });
            const ui = makeUi(["architect_re_review"]);
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals(agentAtTurn, "architect");
                assertEquals(statusAtTurn, "draft");
                assertEquals(await captureChildren(), before);
                assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "architect");
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

for (const status of ["ready_for_decomposition", "ready_for_work"] as const) {
    test(`view and cancel keep ${status} Epic approval`, async () => {
        await withRuntimeCommandFixture("epic-no-send-back-", async ({ projectRoot, setModelResponseFactory }) => {
            await writePlan(projectRoot, "epic", { classification: "PROJECT", status });
            let modelTurns = 0;
            setModelResponseFactory(() => {
                modelTurns++;
                return fauxAssistantMessage(fauxText("Unexpected turn"));
            });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["view", "cancel"]);
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.attrs.status, status);
                assertEquals(modelTurns, 0);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

for (const attrs of [
    { status: "draft" },
    { status: "approved" },
    { status: "ready_for_work", type: "sequence" },
    { status: "ready_for_decomposition", type: "sequence" },
] as const) {
    test(`Architect send-back is absent for ${attrs.type || "epic"} at ${attrs.status}`, async () => {
        await withRuntimeCommandFixture("epic-send-back-availability-", async ({ projectRoot }) => {
            await writePlan(projectRoot, "container", { classification: "PROJECT", ...attrs });
            const { runtime, sessionId } = await createRuntime(projectRoot);
            const ui = makeUi(["cancel"]);
            try {
                await runLoadPlanCommand(["container"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
                assertEquals(
                    ui.promptOptions[0].some((option) => option.value === "architect_re_review"),
                    false,
                );
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("container"))?.attrs.status,
                    attrs.status,
                );
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
}

test("Epic send-back reopens the saved parent and leaves both checkout copies unchanged", async () => {
    await withRuntimeCommandFixture("epic-send-back-authority-", async ({ projectRoot, setModelResponseFactory }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        const parent = {
            planId: "parent",
            classification: "PROJECT",
            targetBranch: "epic/epic",
            deliveryBranch: "main",
        } as const;
        const primaryPath = join(projectRoot, "docs/plans/epic.md");
        const worktreePath = await withRetainedPlanFixture(projectRoot, async () => {
            await fsWriteFile(join(projectRoot, ".gitignore"), ".wld/internal/\n");
            await writePlan(projectRoot, "epic", { ...parent, status: "draft" }, "# Stale primary draft\n");
            await git(projectRoot, ["add", "."]);
            await git(projectRoot, ["commit", "-m", "Primary draft"]);
            await git(projectRoot, ["branch", "epic/epic"]);
            const location = await checkoutPlanning.prepareSession({ projectRoot, planName: "epic" });
            assertEquals(location.documentRoot === projectRoot, false);
            assertExists(location.plan);
            await seedPlan(
                location.documentRoot,
                "epic",
                "# Stale planning draft\n",
                { ...location.plan.attrs, status: "draft" },
                { expectedRevision: location.plan.revision },
            );
            return location.documentRoot;
        });
        const checkoutPath = join(worktreePath, "docs/plans/epic.md");
        const checkoutState = async () => ({
            primary: await fsReadFile(primaryPath, "utf8"),
            planning: await fsReadFile(checkoutPath, "utf8"),
            entries: await listEntries(projectRoot),
            refs: await git(projectRoot, ["show-ref"]),
        });
        const body = "# Saved Epic scope\n";
        await writePlan(projectRoot, "epic", { ...parent, status: "ready_for_decomposition" }, body);
        const before = await checkoutState();
        const { runtime, sessionId } = await createRuntime(projectRoot);
        const turns: Array<{ cwd?: string; status?: string; body?: string }> = [];
        setModelResponseFactory(async () => {
            const cwd = runtime.getSessionSnapshot(sessionId)?.cwd;
            const saved = await checkoutPlanDocuments.open(projectRoot).resolve("epic");
            turns.push({ cwd, status: saved.attrs.status, body: saved.body });
            return fauxAssistantMessage(fauxText("Discuss the saved Epic."));
        });
        runtime.setInteractionAdapter(sessionId, {
            requestInteraction: () => {
                throw new Error("Review must not open first");
            },
        });
        const ui = makeUi(["architect_re_review"]);
        try {
            await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI: ui.uiAPI });
            assertEquals(turns, [{ cwd: await fsRealpath(projectRoot), status: "draft", body }]);
            assertEquals(runtime.getSessionSnapshot(sessionId)?.activeAgent, "architect");
            assertEquals(await checkoutState(), before);
            const reopened = await checkoutPlanDocuments.open(worktreePath).resolve("epic");
            assertEquals(reopened.attrs.status, "draft");
            assertEquals(reopened.body, body);
        } finally {
            runtime.closeAllSessions();
        }
    });
});
