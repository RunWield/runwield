import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { legacyPlanFixturePath } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";

import { fileURLToPath } from "node:url";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "@runwield/resources/home";
import { test } from "node:test";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { startReviewWorkspaceServer } from "./server/review-server.ts";
import { join } from "node:path";

import { parsePlanFrontMatter, type PlanFrontMatter } from "@runwield/plans/format";

import type { BrowserPort } from "@runwield/resources/browser";
import { submitPlanForReview } from "./plan-review.ts";
import {
    createScriptedReviewBrowser,
    readReviewPagePayload,
    type ReviewDecisionBody,
} from "../../test-support/browser-review/scripted-review-browser.ts";
import {
    addEntry as addRegistryEntry,
    findById as findRegistryEntryById,
} from "@runwield/project-runtime/test-fixtures";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";
import { prepareSequenceReviewPresentation } from "@runwield/plans/retained-plan-review";

interface PlanReviewFixture {
    dir: string;
    planPath: string;
}

interface ExecutedPlanReviewFixture extends PlanReviewFixture {
    executionDir: string;
    primaryMarkdown: string;
}

const gitFixture = defineCommittedGitFixture({ ".gitignore": ".wld/\nwt-prior/\n" });

function retainedReviewTest(name: string, run: (root: string) => Promise<void>): void {
    test(name, async () => {
        const root = await gitFixture.checkout();
        try {
            await withRetainedPlanFixture(root, () => run(root));
        } finally {
            await fsRm(root, { recursive: true, force: true });
        }
    });
}

async function makePlanFile(root?: string, body = "Do the thing."): Promise<PlanReviewFixture> {
    const dir = root ?? (await fsMkdtemp(join(tmpdir(), "runwield-plan-review-")));
    await seedPlan(dir, "plan", `# Plan\n\n${body}\n`, {
        planId: "review-plan",
        classification: "PLANNED_CHANGE",
        status: "draft",
        summary: "Do the thing",
        affectedPaths: [],
    });
    await checkoutWorkflowPreparation.prepareWorkflow(dir, "plan");
    return { dir, planPath: (await checkoutPlanDocuments.open(dir).load("plan"))!.path };
}

async function planStatus(dir: string): Promise<string | undefined> {
    return (await checkoutPlanDocuments.open(dir).load("plan"))?.attrs.status;
}

function approvedDecision(overrides: ReviewDecisionBody = {}): ReviewDecisionBody {
    return {
        approved: true,
        feedback: "looks good",
        approvalAction: "run",
        executionAgent: "engineer",
        collaborationRecommendation: "autonomous",
        ...overrides,
    };
}

function submitDisplayedDecision(
    url: string,
    { documentRevision, reviewRevision }: Awaited<ReturnType<typeof readReviewPagePayload>>,
    body: ReviewDecisionBody,
): Promise<Response> {
    const reviewUrl = new URL(url);
    const token = reviewUrl.searchParams.get("token");
    if (!token) throw new Error("Review URL did not contain a token.");
    return fetch(new URL(`/api/review/decision?token=${encodeURIComponent(token)}`, reviewUrl.origin), {
        method: "POST",
        headers: { "content-type": "application/json", "x-runwield-review-token": token },
        body: JSON.stringify({ reviewRevision, documentRevision, ...body }),
    });
}

function decisionBrowserAfter(
    beforeDecision: () => Promise<void>,
    body: ReviewDecisionBody,
    revisedText?: string,
): BrowserPort {
    return {
        async open(url: string): Promise<boolean> {
            const original = await readReviewPagePayload(url);
            await beforeDecision();
            const submit = (displayed: typeof original) => submitDisplayedDecision(url, displayed, body);
            assertEquals((await submit(original)).status, 409);
            const refreshed = await readReviewPagePayload(url);
            assertEquals(refreshed.documentRevision === original.documentRevision, false);
            if (revisedText) assertStringIncludes(refreshed.plan, revisedText);
            assertEquals((await submit(original)).status, 409);
            const response = await submit(refreshed);
            if (!response.ok) throw new Error(`Review decision failed: ${response.status}: ${await response.text()}`);
            return true;
        },
    };
}

test("grouped Sequence chat preserves intermediate-round intent with its decision", async () => {
    const dir = await fsMkdtemp(join(tmpdir(), "runwield-sequence-chat-"));
    try {
        await seedPlan(dir, "sequence", "# Sequence\n", {
            planId: "review-sequence",
            classification: "PROJECT",
            type: "sequence",
            status: "draft",
        });
        await seedPlan(dir, "sequence/child", "# Child\n", {
            planId: "review-sequence-child",
            classification: "PLANNED_CHANGE",
            status: "draft",
            parentPlan: "sequence",
            order: 1,
        });
        const documents = await prepareSequenceReviewPresentation(dir, "sequence");
        const scripted = createScriptedReviewBrowser("deny", {
            approved: false,
            feedback: "Revise the group.",
            conversationTurn: true,
            documents: documents.map((doc) => ({ planId: doc.planId, plan: doc.plan })),
        });
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "sequence",
            planPath: (await checkoutPlanDocuments.open(dir).load("sequence"))!.path,
            sequenceDocuments: documents,
            browser: scripted.browser,
        });
        assertEquals(result.conversationTurn, true);
        assertEquals(result.sequenceDecision?.feedback, "Revise the group.");
        assertEquals((await checkoutPlanDocuments.open(dir).load("sequence"))?.attrs.status, "draft");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("submitPlanForReview serves a real review and records approval metadata", async () => {
    const { dir, planPath } = await makePlanFile();
    const scriptedBrowser = createScriptedReviewBrowser("decision", approvedDecision());
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            triageMeta: {
                classification: "PLANNED_CHANGE",
                workKind: "DOCUMENTATION",
                complexity: "MEDIUM",
                summary: "Add the thing",
                affectedPaths: ["src/a.js"],
            },
            browser: scriptedBrowser.browser,
        });

        const savedPlan = await checkoutPlanDocuments.open(dir).load("plan");
        assertEquals(result.approved, true);
        assertEquals(result.feedback, "looks good");
        assertEquals(result.approvalAction, "run");
        assertEquals(result.revision, savedPlan?.revision);
        assertEquals(savedPlan?.attrs.status, "approved");
        assertEquals(savedPlan?.attrs.classification, "PLANNED_CHANGE");
        assertEquals(savedPlan?.attrs.workKind, "DOCUMENTATION");
        assertStringIncludes(scriptedBrowser.urls[0], "/review/plan?token=");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("two live Plan Reviews on one listener read and approve each Project independently", async () => {
    const first = await makePlanFile(undefined, "First Project's Plan.");
    const second = await makePlanFile(undefined, "Second Project's Plan.");
    const firstOpened = Promise.withResolvers<string>();
    const releaseFirst = Promise.withResolvers<void>();
    const controller = new AbortController();
    const scripted = createScriptedReviewBrowser("decision", approvedDecision());
    const firstReview = submitPlanForReview({
        cwd: first.dir,
        planName: "plan",
        planPath: first.planPath,
        signal: controller.signal,
        browser: {
            async open(url) {
                firstOpened.resolve(url);
                await releaseFirst.promise;
                return controller.signal.aborted ? false : await scripted.browser.open(url);
            },
        },
    });
    try {
        const firstUrl = await Promise.race([
            firstOpened.promise,
            firstReview.then(() => {
                throw new Error("The first review finished before opening its page.");
            }),
        ]);
        assertStringIncludes((await readReviewPagePayload(firstUrl)).plan, "First Project's Plan.");
        const secondReview = await submitPlanForReview({
            cwd: second.dir,
            planName: "plan",
            planPath: second.planPath,
            signal: controller.signal,
            browser: {
                async open(url) {
                    assertEquals(new URL(url).origin, new URL(firstUrl).origin);
                    assertStringIncludes((await readReviewPagePayload(url)).plan, "Second Project's Plan.");
                    assertStringIncludes((await readReviewPagePayload(firstUrl)).plan, "First Project's Plan.");
                    return await scripted.browser.open(url);
                },
            },
        });
        assertEquals(secondReview.approved, true);
        assertEquals(await planStatus(first.dir), "draft");
        assertEquals(await planStatus(second.dir), "approved");
        releaseFirst.resolve();
        assertEquals((await firstReview).approved, true);
        assertEquals(await planStatus(first.dir), "approved");
    } finally {
        controller.abort();
        releaseFirst.resolve();
        await Promise.allSettled([firstReview]);
        await Promise.all([fsRm(first.dir, { recursive: true }), fsRm(second.dir, { recursive: true })]);
    }
});

retainedReviewTest("a retained review accepts a historical inline controller timestamp update", async (root) => {
    const { dir, planPath } = await makePlanFile(root);
    const original = (await fsReadFile(planPath, "utf8")).replace(
        'status: "draft"',
        'status: "draft"\nupdatedAt: "2026-11-01T00:00:00.000Z"',
    );
    await fsWriteFile(planPath, original);
    const browser: BrowserPort = {
        async open(url) {
            const before = await readReviewPagePayload(url);
            await fsWriteFile(planPath, original.replace("2026-11-01", "2026-11-02"));
            const response = await submitDisplayedDecision(url, before, approvedDecision());
            assertEquals(response.status, 200, await response.text());
            return true;
        },
    };
    const result = await submitPlanForReview({ cwd: dir, planName: "plan", planPath, browser });
    assertEquals(result.approved, true, result.feedback);
});

retainedReviewTest("submitPlanForReview can approve a refreshed front matter rewrite", async (root) => {
    const { dir, planPath } = await makePlanFile(root);
    const browser = decisionBrowserAfter(async () => {
        const before = await fsReadFile(planPath, "utf8");
        const reformatted = before.replace('status: "draft"', "status: draft");
        if (reformatted === before) throw new Error("Fixture did not contain quoted draft status.");
        await fsWriteFile(planPath, reformatted);
    }, approvedDecision());
    try {
        const result = await submitPlanForReview({ cwd: dir, planName: "plan", planPath, browser });

        assertEquals(result.approved, true);
        assertEquals(result.cancellationReason, undefined);
        assertEquals((await checkoutPlanDocuments.open(dir).load("plan"))?.attrs.status, "approved");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

retainedReviewTest("submitPlanForReview can approve refreshed Markdown formatting", async (root) => {
    const { dir, planPath } = await makePlanFile(root);
    const before = (await fsReadFile(planPath, "utf8")).replace(
        "Do the thing.",
        "Load every dashboard card independently while retaining verified rows and showing clear loading states.\n\n" +
            "- Keep the existing dashboard rows visible while unrelated projects are still loading their data.\n\n" +
            "| State | Display |\n| --- | --- |\n| Pending | Loading |\n",
    );
    await fsWriteFile(planPath, before);
    const browser = decisionBrowserAfter(async () => {
        const formatted = await captureForegroundProcess(process.execPath, {
            args: [
                "run",
                "--no-install",
                fileURLToPath(new URL("../../node_modules/prettier/bin/prettier.cjs", import.meta.url)),
                "--parser",
                "markdown",
                "--prose-wrap",
                "always",
                "--print-width",
                "50",
                "--write",
                planPath,
            ],
            cwd: getCwd(),
        });
        assertEquals(formatted.success, true);
        assertEquals((await fsReadFile(planPath, "utf8")) === before, false);
    }, approvedDecision());
    try {
        const result = await submitPlanForReview({ cwd: dir, planName: "plan", planPath, browser });

        assertEquals(result.approved, true, result.feedback);
        assertEquals(result.cancellationReason, undefined);
        assertEquals((await checkoutPlanDocuments.open(dir).load("plan"))?.attrs.status, "approved");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

retainedReviewTest("submitPlanForReview displays and approves a substantive edit only after reload", async (root) => {
    const { dir, planPath } = await makePlanFile(root);
    const browser = decisionBrowserAfter(
        async () => {
            const before = await fsReadFile(planPath, "utf8");
            await fsWriteFile(planPath, before.replace("Do the thing.", "Do a different thing."));
        },
        approvedDecision(),
        "Do a different thing.",
    );
    try {
        const result = await submitPlanForReview({ cwd: dir, planName: "plan", planPath, browser });

        assertEquals(result.approved, true);
        assertEquals((await checkoutPlanDocuments.open(dir).load("plan"))?.attrs.status, "approved");
        assertStringIncludes(await fsReadFile(planPath, "utf8"), "Do a different thing.");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

retainedReviewTest(
    "submitPlanForReview persists approved execution policy and preserves custom front matter",
    async (root) => {
        const { dir, planPath } = await makePlanFile(root);
        await fsWriteFile(
            planPath,
            `---
classification: FEATURE
frontend: true
customField: keep-me
---
# Plan
`,
        );
        const scriptedBrowser = createScriptedReviewBrowser("decision", approvedDecision({ approvalAction: "later" }));
        try {
            const result = await submitPlanForReview({
                cwd: dir,
                planName: "plan",
                planPath,
                browser: scriptedBrowser.browser,
            });
            const markdown = await fsReadFile(planPath, "utf8");
            const parsed = parsePlanFrontMatter(markdown);

            assertEquals(parsed.attrs.executionAgent, "engineer");
            assertEquals(parsed.attrs.collaborationRecommendation, "autonomous");
            assertEquals(parsed.attrs.frontend, undefined);
            assertStringIncludes(markdown, 'customField: "keep-me"');
            assertEquals(result.approvalAction, "later");
        } finally {
            await fsRm(dir, { recursive: true });
        }
    },
);

test("submitPlanForReview restores trusted PROJECT policy boundaries", async () => {
    const { dir, planPath } = await makePlanFile();
    const scriptedBrowser = createScriptedReviewBrowser("decision", {
        approved: true,
        feedback: "decompose",
        approvalAction: "decompose",
        plan: `---
classification: FEATURE
executionAgent: frontend-engineer
collaborationRecommendation: pair
---
# Edited Project
`,
    });
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            triageMeta: { classification: "PROJECT", complexity: "HIGH", summary: "Epic", affectedPaths: [] },
            browser: scriptedBrowser.browser,
        });
        const attrs = (await checkoutPlanDocuments.open(dir).load("plan"))?.attrs;

        assertEquals(result.approved, true);
        assertEquals(attrs?.classification, "PROJECT");
        assertEquals(attrs?.executionAgent, undefined);
        assertEquals(attrs?.collaborationRecommendation, undefined);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("submitPlanForReview restores trusted planned-change classification before approved policy", async () => {
    const { dir, planPath } = await makePlanFile();
    const scriptedBrowser = createScriptedReviewBrowser(
        "decision",
        approvedDecision({
            plan: `---
classification: PROJECT
---
# Edited Feature
`,
            executionAgent: "frontend-engineer",
            collaborationRecommendation: "pair",
        }),
    );
    try {
        await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            triageMeta: {
                classification: "PLANNED_CHANGE",
                complexity: "MEDIUM",
                summary: "Feature",
                affectedPaths: [],
            },
            browser: scriptedBrowser.browser,
        });
        const attrs = (await checkoutPlanDocuments.open(dir).load("plan"))?.attrs;

        assertEquals(attrs?.classification, "PLANNED_CHANGE");
        assertEquals(attrs?.executionAgent, "frontend-engineer");
        assertEquals(attrs?.collaborationRecommendation, "pair");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

retainedReviewTest(
    "submitPlanForReview feedback writes the edited Plan without applying approval policy",
    async (root) => {
        const { dir, planPath } = await makePlanFile(root);
        const scriptedBrowser = createScriptedReviewBrowser("deny", {
            feedback: "revise",
            plan: `---
classification: FEATURE
executionAgent: frontend-engineer
collaborationRecommendation: pair
---
# Plan
`,
        });
        try {
            const result = await submitPlanForReview({
                cwd: dir,
                planName: "plan",
                planPath,
                browser: scriptedBrowser.browser,
            });
            const attrs = (await checkoutPlanDocuments.open(dir).load("plan"))?.attrs;

            assertEquals(result.approved, false);
            assertEquals(attrs?.executionAgent, "frontend-engineer");
            assertEquals(attrs?.collaborationRecommendation, "pair");
            assertEquals(attrs?.status, "draft");
        } finally {
            await fsRm(dir, { recursive: true });
        }
    },
);

test("submitPlanForReview rejects malformed empty feedback without writing the Plan", async () => {
    const { dir, planPath } = await makePlanFile();
    const originalPlan = await fsReadFile(planPath, "utf8");
    const scriptedBrowser = createScriptedReviewBrowser("deny", { feedback: "" });
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            browser: scriptedBrowser.browser,
        });

        assertEquals(result.cancellationReason, "malformed_review_response");
        assertEquals(await fsReadFile(planPath, "utf8"), originalPlan);
        assertEquals(await planStatus(dir), "draft");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("submitPlanForReview loads image bytes from real feedback transport", async () => {
    const { dir, planPath } = await makePlanFile();
    const imagePath = join(dir, "reference.png");
    await fsWriteFile(imagePath, new Uint8Array([137, 80, 78, 71]));
    const scriptedBrowser = createScriptedReviewBrowser("deny", {
        feedback: "change this",
        globalAttachments: [{ path: imagePath, name: "reference" }],
    });
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            browser: scriptedBrowser.browser,
        });

        assertEquals(result.images, [{ base64: "iVBORw==", mimeType: "image/png", name: "reference" }]);
        assertEquals(await planStatus(dir), "draft");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("submitPlanForReview exit does not write the Plan", async () => {
    const { dir, planPath } = await makePlanFile();
    const originalPlan = await fsReadFile(planPath, "utf8");
    const scriptedBrowser = createScriptedReviewBrowser("exit", { reviewType: "plan" });
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            browser: scriptedBrowser.browser,
        });

        assertEquals(result.canceled, true);
        assertEquals(result.cancellationReason, "review_exit");
        assertEquals(await fsReadFile(planPath, "utf8"), originalPlan);
        assertEquals(await planStatus(dir), "draft");
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

test("submitPlanForReview cancellation revokes the real review registration without writing", async () => {
    const { dir, planPath } = await makePlanFile();
    const other = startReviewWorkspaceServer({
        cwd: dir,
        token: crypto.randomUUID(),
        reviewPayload: { plan: "# Other review" },
        reviewType: "plan",
    });
    const originalPlan = await fsReadFile(planPath, "utf8");
    const controller = new AbortController();
    let openedUrl = "";
    let markOpened: () => void = () => {};
    const opened = new Promise<void>((resolveOpened) => (markOpened = resolveOpened));
    const browser: BrowserPort = {
        open: (url: string) => {
            openedUrl = url;
            markOpened();
            return Promise.resolve(true);
        },
    };
    try {
        const pending = submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            signal: controller.signal,
            browser,
        });
        await opened;
        controller.abort();

        assertEquals(await pending, {
            approved: false,
            canceled: true,
            feedback: "Cancelled by user (Esc)",
            cancellationReason: "abort_signal",
        });
        assertStringIncludes(openedUrl, "/review/plan?token=");
        assertEquals(await fsReadFile(planPath, "utf8"), originalPlan);
        assertEquals(new URL(openedUrl).origin, other.url);
        const revoked = await fetch(openedUrl);
        assertEquals(revoked.status, 401);
        assertEquals(revoked.headers.get("cache-control"), "no-store");
        await revoked.text();
    } finally {
        await other.stop();
        await fsRm(dir, { recursive: true });
    }
});

/**
 * Build a Plan that already ran, together with the registry entry recording the
 * execution generation it owns.
 */
async function makeExecutedPlanWithWorktree(
    dir: string,
    status: PlanFrontMatter["status"],
): Promise<ExecutedPlanReviewFixture> {
    await seedPlan(dir, "plan", "# Plan\n\nDo the thing.\n", {
        classification: "PLANNED_CHANGE",
        status,
        summary: "Do the thing",
        affectedPaths: [],
        planId: "plan-executed-id",
    });
    await git(dir, ["add", "docs"]);
    await git(dir, ["commit", "-m", "Save review Plan"]);
    const executionDir = join(dir, "wt-prior");
    await git(dir, ["worktree", "add", "-b", "worktree/plan", executionDir]);
    await addRegistryEntry(dir, {
        id: "wt-prior",
        planName: "plan",
        planId: "plan-executed-id",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        baseCommit: await git(dir, ["rev-parse", "HEAD"]),
        baseTree: await git(dir, ["rev-parse", "HEAD^{tree}"]),
        branch: "worktree/plan",
        path: executionDir,
        status: "active",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
    });
    return {
        dir,
        executionDir,
        planPath: legacyPlanFixturePath(executionDir, "plan"),
        primaryMarkdown: await fsReadFile(legacyPlanFixturePath(dir, "plan"), "utf8"),
    };
}

retainedReviewTest("submitPlanForReview approval preserves the prior execution attempt", async (root) => {
    const { dir, executionDir, planPath, primaryMarkdown } = await makeExecutedPlanWithWorktree(root, "ready_for_work");
    const scriptedBrowser = createScriptedReviewBrowser("decision", approvedDecision());
    try {
        const result = await submitPlanForReview({
            cwd: dir,
            planName: "plan",
            planPath,
            browser: scriptedBrowser.browser,
        });

        assertEquals(result.approved, true);
        const savedPlan = await checkoutPlanDocuments.open(executionDir).load("plan");
        assertEquals(savedPlan?.attrs.status, "approved");
        assertEquals(savedPlan?.attrs.worktreeId, "wt-prior", "review must retain the implementation attempt");
        assertEquals(savedPlan?.attrs.worktreeStatus, "active");
        assertEquals((await findRegistryEntryById(dir, "wt-prior"))?.status, "active");
        assertEquals(await fsReadFile(legacyPlanFixturePath(dir, "plan"), "utf8"), primaryMarkdown);
    } finally {
        await fsRm(dir, { recursive: true });
    }
});

retainedReviewTest(
    "submitPlanForReview leaves the execution generation alone when no reopen is needed",
    async (root) => {
        const { dir, executionDir, planPath, primaryMarkdown } = await makeExecutedPlanWithWorktree(root, "draft");
        const scriptedBrowser = createScriptedReviewBrowser("decision", approvedDecision());
        try {
            await submitPlanForReview({ cwd: dir, planName: "plan", planPath, browser: scriptedBrowser.browser });

            // A draft is reviewable as-is, so there is no generation to detach and the
            // registry entry must be left exactly as it was.
            assertEquals(await planStatus(executionDir), "approved");
            assertEquals((await findRegistryEntryById(dir, "wt-prior"))?.status, "active");
            assertEquals((await checkoutPlanDocuments.open(executionDir).load("plan"))?.attrs.worktreeId, "wt-prior");
            assertEquals(await fsReadFile(legacyPlanFixturePath(dir, "plan"), "utf8"), primaryMarkdown);
        } finally {
            await fsRm(dir, { recursive: true });
        }
    },
);
