import { checkoutPlanArchive } from "@runwield/plans/checkout-archive";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { holdPlanFixtureCatalogLock } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { seedPlan, seedPlanState } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";

import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";
import type { UiAPI } from "../../../tui/api.ts";
import {
    createTestWorktreeAttempt,
    git,
} from "../../../../test-support/integration/project-runtime/testing/worktree-test-helpers.ts";
import { updateEntry } from "@runwield/project-runtime/test-fixtures";
import { ok, rejects } from "node:assert/strict";

import { archiveEpicWithChildren } from "./plan-epic-archive.ts";

test("Epic archive uses the child document in its planning worktree", async () => {
    await withRuntimeCommandFixture("archive-epic-child-authority-", async ({ projectRoot, homeDir }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Epic", { classification: "PROJECT", status: "verified" });
            await seedPlan(projectRoot, "epic/repair", "# Catalog copy", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                status: "draft",
                planId: "repair-id",
            });
            await git(projectRoot, ["add", "docs"]);
            await git(projectRoot, ["commit", "-m", "fixture Plans"]);
            const entry = await createTestWorktreeAttempt({
                projectRoot,
                planName: "epic/repair",
                planId: "repair-id",
                worktreeRoot: `${homeDir}/worktrees`,
            });
            await updateEntry(projectRoot, entry.id, { status: "planning" });
            const child = await checkoutPlanDocuments.open(entry.path).load("epic/repair");
            if (!child) throw new Error("Missing fixture child");
            await seedPlan(
                entry.path,
                "epic/repair",
                "# Current repair notes",
                { ...child.attrs, order: 14 },
                {
                    expectedRevision: child.revision,
                },
            );
            const completed = Promise.withResolvers<string>();
            const messages: string[] = [];
            const uiAPI: UiAPI = {
                abortActivePrompt: () => {},
                appendSystemMessage: (message) => {
                    messages.push(message);
                    if (message.startsWith("Archived Epic") || message.startsWith("Archive failed"))
                        completed.resolve(message);
                },
                appendAgentMessageStart: () => ({ appendText: () => {} }),
                requestRender: () => {},
                promptSelect: () => Promise.resolve("confirm"),
                promptText: () => Promise.resolve(null),
                showModelSelector: () => {},
            };
            const epic = await checkoutPlanDocuments.open(projectRoot).load("epic");
            if (!epic) throw new Error("Missing fixture Epic");
            ok(
                await archiveEpicWithChildren({ projectRoot, plan: { planName: "epic", attrs: epic.attrs }, uiAPI }),
                messages.join("\n"),
            );
            const timeout = AbortSignal.timeout(30000);
            const message = await Promise.race([
                completed.promise,
                new Promise<string>((_, reject) =>
                    timeout.addEventListener(
                        "abort",
                        () => reject(new Error(`Archive did not finish: ${messages.join("\n")}`)),
                        { once: true },
                    ),
                ),
            ]);
            assertEquals(message.startsWith("Archived Epic"), true, message);
            const archivedChild = await checkoutPlanDocuments.open(entry.path).archived("epic/repair");
            assertEquals(archivedChild?.body, "# Current repair notes");
            assertEquals(archivedChild?.attrs.order, 14);
            assertEquals(await checkoutPlanDocuments.open(entry.path).load("epic/repair"), null);
            assertEquals((await checkoutPlanDocuments.open(projectRoot).archived("epic"))?.body, "# Epic");
        });
    });
});

test("an Epic edited while its menu is open keeps its catalog entry and its children", async () => {
    await withRuntimeCommandFixture("archive-stale-epic-", async ({ projectRoot }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Original", { classification: "PROJECT", status: "verified" });
            await seedPlan(projectRoot, "epic/child", "# Child", { parentPlan: "epic", status: "draft" });
            const opened = await checkoutPlanDocuments.open(projectRoot).load("epic");
            ok(opened);
            await seedPlan(projectRoot, "epic", "# Edited", opened.attrs, { expectedRevision: opened.revision });
            const messages: string[] = [];
            const uiAPI: UiAPI = {
                abortActivePrompt: () => {},
                appendSystemMessage: (message) => messages.push(message),
                appendAgentMessageStart: () => ({ appendText: () => {} }),
                requestRender: () => {},
                promptText: () => Promise.resolve(null),
                showModelSelector: () => {},
                promptSelect: () => {
                    throw new Error("Stale archive reached confirmation");
                },
            };
            assertEquals(
                await archiveEpicWithChildren({ projectRoot, plan: { ...opened, planName: "epic" }, uiAPI }),
                false,
            );
            ok(messages.some((message) => message.includes("selected Epic changed")));
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic"))?.body, "# Edited");
            assertEquals((await checkoutPlanDocuments.open(projectRoot).load("epic/child"))?.body, "# Child");
        });
    });
});

test("the Load Plan Epic menu refuses a listed child whose authoritative document already names another Epic", async () => {
    await withRuntimeCommandFixture("archive-epic-stale-child-list-", async ({ projectRoot }) => {
        await git(projectRoot, ["init", "-b", "main"]);
        await git(projectRoot, ["config", "user.email", "tests@example.com"]);
        await git(projectRoot, ["config", "user.name", "RunWield Tests"]);
        return await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Epic", {
                classification: "PROJECT",
                status: "verified",
                targetBranch: "epic-published",
            });
            await seedPlan(projectRoot, "other", "# Other Epic", { classification: "PROJECT", status: "draft" });
            await seedPlan(projectRoot, "epic/child", "# Published child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                status: "draft",
                planId: "child-id",
            });
            await git(projectRoot, ["add", "docs"]);
            await git(projectRoot, ["commit", "-m", "Publish original Epic family"]);
            await git(projectRoot, ["branch", "epic-published"]);
            const documents = checkoutPlanDocuments.open(projectRoot);
            const child = (await documents.load("epic/child"))!;
            await seedPlanState(
                projectRoot,
                "epic/child",
                { parentPlan: "other" },
                {},
                { expectedRevision: child.revision },
            );
            const listed = await documents.children("epic");
            assertEquals(
                listed.map(({ name, attrs }) => [name, attrs.parentPlan]),
                [["epic/child", "epic"]],
            );
            const authority = await checkoutPlanLocations.inspect(projectRoot, "epic/child");
            assertEquals(authority.plan?.attrs.parentPlan, "other");
            const messages: string[] = [];
            const runtime = createSessionRuntime();
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            let showedArchiveChoice = false;
            let showedConfirmation = false;
            const uiAPI: UiAPI = {
                abortActivePrompt: () => {},
                appendSystemMessage: (message) => messages.push(message),
                appendAgentMessageStart: () => ({ appendText: () => {} }),
                requestRender: () => {},
                promptSelect(title, options) {
                    if (!showedArchiveChoice && options.some(({ value }) => value === "archive_epic")) {
                        showedArchiveChoice = true;
                        return Promise.resolve("archive_epic");
                    }
                    if (title === "Archive this Epic and its child Plans?") showedConfirmation = true;
                    return Promise.resolve(null);
                },
                promptText: () => Promise.resolve(null),
                showModelSelector: () => {},
            };
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI });
                assertEquals(showedArchiveChoice, true);
                assertEquals(
                    showedConfirmation,
                    false,
                    "The stale membership must be detected before asking to archive it.",
                );
                assertStringIncludes(messages.join("\n"), "Plan changed while selecting Plans to archive: epic/child");
                assertEquals((await documents.load("epic"))?.body, "# Epic");
                assertEquals((await documents.load("epic/child"))?.attrs.parentPlan, "other");
                assertEquals(await documents.archives(), []);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

test("load-plan keeps an Epic family active when a child changes parent during archive confirmation", async () => {
    await withRuntimeCommandFixture("archive-epic-reparented-child-", async ({ projectRoot }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "epic", "# Original Epic", { classification: "PROJECT", status: "verified" });
            await seedPlan(projectRoot, "other", "# Other Epic", { classification: "PROJECT", status: "draft" });
            await seedPlan(projectRoot, "epic/01-unchanged", "# First child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                order: 1,
                status: "draft",
            });
            await seedPlan(projectRoot, "epic/02-reparented", "# Second child", {
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                order: 2,
                status: "draft",
            });
            const documents = checkoutPlanDocuments.open(projectRoot);
            const failure = Promise.withResolvers<string>();
            const runtime = createSessionRuntime();
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            let showedArchiveChoice = false;
            let showedConfirmation = false;
            const uiAPI: UiAPI = {
                abortActivePrompt: () => {},
                appendSystemMessage: (message) => {
                    if (message.startsWith("Archive failed")) failure.resolve(message);
                },
                appendAgentMessageStart: () => ({ appendText: () => {} }),
                requestRender: () => {},
                async promptSelect(title, options) {
                    if (!showedArchiveChoice && options.some(({ value }) => value === "archive_epic")) {
                        showedArchiveChoice = true;
                        return "archive_epic";
                    }
                    if (title === "Archive this Epic and its child Plans?") {
                        showedConfirmation = true;
                        const child = (await documents.load("epic/02-reparented"))!;
                        await seedPlanState(
                            projectRoot,
                            "epic/02-reparented",
                            { parentPlan: "other" },
                            {},
                            { expectedRevision: child.revision },
                        );
                        return "confirm";
                    }
                    return null;
                },
                promptText: () => Promise.resolve(null),
                showModelSelector: () => {},
            };
            try {
                await runLoadPlanCommand(["epic"], { sessionRuntime: runtime, sessionId, uiAPI });
                assertEquals(showedArchiveChoice, true);
                assertEquals(showedConfirmation, true);
                const timeout = AbortSignal.timeout(30_000);
                const message = await Promise.race([
                    failure.promise,
                    new Promise<string>((_, reject) =>
                        timeout.addEventListener(
                            "abort",
                            () => reject(new Error("Archive did not report the changed child")),
                            {
                                once: true,
                            },
                        ),
                    ),
                ]);
                assertStringIncludes(message, "Plan changed after archive confirmation opened: epic/02-reparented");
                assertEquals((await documents.load("epic"))?.body, "# Original Epic");
                assertEquals((await documents.load("epic/01-unchanged"))?.body, "# First child");
                assertEquals((await documents.load("epic/02-reparented"))?.attrs.parentPlan, "other");
                assertEquals(await documents.archives(), []);
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});

test("stale archive metadata blocks without claiming an interrupted Plan update", async () => {
    await withRuntimeCommandFixture("archive-stale-metadata-", async ({ projectRoot }) => {
        await seedPlan(projectRoot, "finished", "# Finished", { status: "verified" });
        await rejects(
            checkoutPlanArchive.archiveObserved(projectRoot, { planName: "finished", revision: "unread-revision" }, {}),
            (error: Error) => {
                assertEquals(error.message.includes("changed after this operation read it"), true);
                assertEquals(error.message.includes("Reload the Plan and retry"), true);
                assertEquals(error.message.includes("previous Plan update"), false);
                assertEquals(error.message.includes("plans doctor"), false);
                return true;
            },
        );
        assertEquals((await checkoutPlanDocuments.open(projectRoot).load("finished"))?.body, "# Finished");
        assertEquals(await checkoutPlanDocuments.open(projectRoot).archived("finished"), null);
    });
});

for (const epic of [false, true]) {
    test(`load-plan reopens its picker while ${epic ? "Epic" : "Plan"} archive waits for storage`, async () => {
        await withRuntimeCommandFixture("archive-background-", async ({ projectRoot }) => {
            await withRetainedPlanFixture(projectRoot, async () => {
                await seedPlan(projectRoot, "finished", "# Finished", {
                    status: "verified",
                    classification: epic ? "PROJECT" : "PLANNED_CHANGE",
                });
                await seedPlan(projectRoot, "next-plan", "# Next", { status: "draft" });
                const runtime = createSessionRuntime();
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
                const release = Promise.withResolvers<void>();
                const locked = Promise.withResolvers<void>();
                const completed = Promise.withResolvers<void>();
                let holding: Promise<void> | undefined;
                let returned = false;
                const messages: string[] = [];
                let pickerOpened = false;
                const uiAPI: UiAPI = {
                    abortActivePrompt: () => {},
                    appendSystemMessage: (message) => {
                        messages.push(message);
                        if (message.startsWith("Archived")) completed.resolve();
                    },
                    appendAgentMessageStart: () => ({ appendText: () => {} }),
                    requestRender: () => {},
                    promptSelect: async (title, choices) => {
                        if (title === "Load plan:") {
                            pickerOpened = true;
                            assertEquals(
                                choices.map((choice) => choice.value),
                                ["next-plan"],
                            );
                            return null;
                        }
                        if (title.startsWith("Archive this Epic")) return "confirm";
                        if (holding) return epic ? "archive_epic" : "archive";
                        holding = holdPlanFixtureCatalogLock(projectRoot, async () => {
                            locked.resolve();
                            await release.promise;
                        });
                        await locked.promise;
                        return epic ? "archive_epic" : "archive";
                    },
                    promptText: () => Promise.resolve(null),
                    showModelSelector: () => {},
                };
                const running = runLoadPlanCommand(["finished"], { sessionRuntime: runtime, sessionId, uiAPI }).then(
                    () => {
                        returned = true;
                    },
                );
                try {
                    await Promise.race([
                        locked.promise,
                        running.then(() => {
                            throw new Error(`Archive menu did not acquire storage: ${messages.join("\n")}`);
                        }),
                    ]);
                    await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 500))]);
                    assertEquals(returned, true, "Archive must not hold the menu while storage is locked");
                    assertEquals(pickerOpened, true, "Archive must reopen Load Plan while storage is locked");
                    await runLoadPlanCommand(["finished"], { sessionRuntime: runtime, sessionId, uiAPI });
                    assertEquals(
                        messages.some((message) => message.startsWith("Archive is already running")),
                        true,
                    );
                    assertEquals(
                        messages.some((message) => message.startsWith("Archived")),
                        false,
                    );
                } finally {
                    release.resolve();
                    await holding;
                    await running;
                    await Promise.race([
                        completed.promise,
                        new Promise((_, reject) => setTimeout(() => reject(new Error("Archive did not finish")), 5000)),
                    ]);
                    assertEquals(
                        (await checkoutPlanDocuments.open(projectRoot).archived("finished"))?.attrs.archivedFromStatus,
                        "verified",
                    );
                    runtime.closeAllSessions();
                }
            });
        });
    });
}

test("load-plan reports a background archive failure and keeps the active Plan", async () => {
    await withRuntimeCommandFixture("archive-background-failure-", async ({ projectRoot }) => {
        await withRetainedPlanFixture(projectRoot, async () => {
            await seedPlan(projectRoot, "finished", "# Finished", { status: "verified" });
            const runtime = createSessionRuntime();
            const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
            const failed = Promise.withResolvers<string>();
            const messages: string[] = [];
            const uiAPI: UiAPI = {
                abortActivePrompt: () => {},
                appendSystemMessage: (message) => {
                    messages.push(message);
                    if (message.startsWith("Archive failed for")) failed.resolve(message);
                },
                appendAgentMessageStart: () => ({ appendText: () => {} }),
                requestRender: () => {},
                promptSelect: async (title) => {
                    if (title === "Load plan:") return null;
                    await seedPlan(projectRoot, "archived/finished", "# Earlier archive", { status: "verified" });
                    return "archive";
                },
                promptText: () => Promise.resolve(null),
                showModelSelector: () => {},
            };
            try {
                await runLoadPlanCommand(["finished"], { sessionRuntime: runtime, sessionId, uiAPI });
                const message = await Promise.race([
                    failed.promise,
                    new Promise<string>((_, reject) =>
                        setTimeout(() => reject(new Error("No archive failure report")), 5000),
                    ),
                ]);
                assertEquals(message.includes("Archived Plan already exists"), true);
                assertEquals(
                    (await checkoutPlanDocuments.open(projectRoot).load("finished"))?.attrs.status,
                    "verified",
                );
                assertEquals(
                    messages.some((entry) => entry.startsWith("Archived")),
                    false,
                );
            } finally {
                runtime.closeAllSessions();
            }
        });
    });
});
