import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan } from "../../../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { readFile as fsReadFile, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { join } from "node:path";

import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { withRuntimeCommandFixture as withBaseRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";

const withRuntimeCommandFixture: typeof withBaseRuntimeCommandFixture = (prefix, run) =>
    withBaseRuntimeCommandFixture(prefix, (fixture) =>
        withRetainedPlanFixture(fixture.projectRoot, () => run(fixture)),
    );

test("load-plan offers code review again after closing, including in a fresh Session", async () => {
    await withRuntimeCommandFixture("code-review-close-", async ({ projectRoot, setModelResponseFactory }) => {
        setModelResponseFactory(() => {
            throw new Error("Closing or reopening review must not run an Agent turn");
        });
        await seedPlan(projectRoot, "review-later", "# Review later\n", {
            classification: "PLANNED_CHANGE",
            status: "reviewed",
            executionMode: "non_git_in_place",
            humanReviewMode: "ask",
            humanReviewDecision: null,
            affectedPaths: [],
        });
        const implementationPath = join(projectRoot, "implementation.txt");
        await fsWriteFile(implementationPath, "ready for review\n");
        const offers: string[] = [];
        let reviews = 0;
        for (const choice of ["close", "close", "open"]) {
            const runtime = createSessionRuntime();
            const messages: string[] = [];
            try {
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "router" });
                runtime.setInteractionAdapter(sessionId, {
                    requestInteraction(request) {
                        if (request.type === "code_review") {
                            reviews++;
                            return { outcome: "canceled" };
                        }
                        assertEquals(request.type, "select");
                        if (request.prompt.includes("code review before merge")) {
                            assertEquals(
                                request.options?.map((option) => option.value),
                                ["open", "skip", "close"],
                            );
                            offers.push(request.prompt);
                            return { outcome: "selected", value: choice };
                        }
                        assertStringIncludes(request.prompt, "Pick Retry to open it again");
                        return { outcome: "selected", value: "stop" };
                    },
                });
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if ("message" in event && typeof event.message === "string") messages.push(event.message);
                });
                await runLoadPlanCommand([(await checkoutPlanDocuments.open(projectRoot).load("review-later"))!.path], {
                    sessionRuntime: runtime,
                    sessionId,
                    uiAPI: {
                        abortActivePrompt: () => {},
                        appendSystemMessage: (message) => messages.push(message),
                        appendAgentMessageStart: () => ({ appendText: () => {} }),
                        requestRender: () => {},
                        promptSelect: (prompt) => {
                            assertStringIncludes(prompt, "Plan recovery (reviewed)");
                            return Promise.resolve("validate");
                        },
                        promptText: () => Promise.resolve(null),
                        showModelSelector: () => {},
                    },
                    editor: {
                        disableSubmit: true,
                        setText: () => {},
                        setAutocompleteProvider: () => {},
                        handleInput: () => {},
                    },
                });
                const plan = await checkoutPlanDocuments.open(projectRoot).load("review-later");
                assertEquals(plan?.attrs.status, "reviewed", messages.join("\n"));
                assertEquals(plan?.attrs.humanReviewDecision, null);
                assertEquals(await fsReadFile(implementationPath, "utf8"), "ready for review\n");
                if (choice === "close") {
                    assertEquals(reviews, 0);
                    assertStringIncludes(messages.join("\n"), "/load-plan review-later");
                }
            } finally {
                await runtime.closeAllSessionsWhenIdle();
            }
        }
        assertEquals(offers.length, 3);
        assertEquals(new Set(offers).size, 1);
        assertEquals(reviews, 1);
    });
});
