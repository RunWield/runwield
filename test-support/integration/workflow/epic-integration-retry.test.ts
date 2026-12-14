import { updateRepairFindings } from "@runwield/plans/checkout-epic-decomposition";
import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { StalePlanWriteError } from "@runwield/plans/store-errors";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { recordPlanEvent } from "../plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { readFile as fsReadFile, rename, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { rejects } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { join } from "node:path";
import { setCustomSetting } from "@runwield/pi-ai/settings";

import { git } from "../../git-test-fixture.ts";

import { checkoutPlanning } from "@runwield/plans/checkout-planning";
import { readEpicDeliveryState } from "@runwield/plans/checkout-epic-delivery";
import { runHostedEpicIntegrationGate } from "@runwield/session-runtime/epic-gate";
import { reconcileEpicDelivery } from "@runwield/workflow/epic-integration";
import {
    writePlan,
    childAttrs,
    epicWithPendingSecondChild,
    deliverSecondChild,
    scriptedReviewer,
    scriptedChecks,
    PASSING_CHECKS,
    gateSession,
} from "./epic-integration-test-fixture.ts";

async function epicWithOpenRepairDraft() {
    const { repo } = await epicWithPendingSecondChild();
    return await withRetainedPlanFixture(repo, async () => {
        await deliverSecondChild(repo);
        await reconcileEpicDelivery(repo, "epic");
        const repairName = "epic/03-repair-integration-findings";
        await writePlan(
            repo,
            repairName,
            childAttrs(3, { status: "draft" }),
            [
                "# Repair integration findings",
                "",
                "## Context",
                "",
                "The integration gate checked the Epic branch `epic/epic` at `old-commit` and found the problems below. Keep my inline note.",
                "Keep this context note.",
                "",
                "## Objective",
                "",
                "Keep my objective.",
                "",
                "## Findings",
                "",
                "Old findings.",
                "",
                "## Verification Plan",
                "",
                "Keep my checks.",
                "",
            ].join("\n"),
        );
        await setCustomSetting("codereview", "none", "project", repo);
        return { repo, repairName };
    });
}

test("an implemented Epic can retry with a primary-only repair draft, but the automatic gate still waits", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const state = await readEpicDeliveryState(repo, "epic");
        assertEquals(state?.allSettled, false);
        assertEquals(state?.children.find((child) => child.name === repairName)?.openRepairDraft, true);
        const reconciled = await reconcileEpicDelivery(repo, "epic");
        assertEquals(reconciled.gateReady, false);
        assertEquals(reconciled.gateRetryReady, true);
    });
});

for (const status of ["approved", "in_progress"]) {
    test(`a ${status} repair child blocks an Epic retry`, async () => {
        const { repo, repairName } = await epicWithOpenRepairDraft();
        return await withRetainedPlanFixture(repo, async () => {
            await writePlan(repo, repairName, childAttrs(3, { status }), "# Started repair");
            const reconciled = await reconcileEpicDelivery(repo, "epic");
            assertEquals(reconciled.gateRetryReady, false);
            const result = await runHostedEpicIntegrationGate({
                hostedSession: gateSession().hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                semanticReviewPort: scriptedReviewer({ approved: true }),
                localCIPort: scriptedChecks(PASSING_CHECKS),
            });
            assertEquals(result.kind, "not_ready");
        });
    });
}

test("an undelivered ordinary child blocks retry even with an open repair draft", async () => {
    const { repo } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic/04-extra-scope", childAttrs(4, { status: "draft" }), "# Extra scope");
        assertEquals((await reconcileEpicDelivery(repo, "epic")).gateRetryReady, false);
    });
});

test("a passing retry closes all open repair drafts without changing their bodies or identities", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const older = await checkoutPlanDocuments.open(repo).load(repairName);
        const secondName = "epic/04-repair-integration-findings-2";
        await writePlan(repo, secondName, childAttrs(4, { status: "draft" }), "# Another repair\n");
        const second = await checkoutPlanDocuments.open(repo).load(secondName);
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        const result = await runHostedEpicIntegrationGate({
            hostedSession: gateSession().hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result, { kind: "passed", commit: head });
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "reviewed");
        for (const [name, before] of [
            [repairName, older],
            [secondName, second],
        ] as const) {
            const after = await checkoutPlanDocuments.open(repo).load(name);
            assertEquals(after?.attrs.status, "closed_without_verification");
            assertEquals(after?.attrs.planId, before?.attrs.planId);
            assertEquals(after?.attrs.order, before?.attrs.order);
            assertEquals(after?.body, before?.body);
            assertStringIncludes(after?.attrs.closedWithoutVerificationReason || "", head);
            assertStringIncludes(after?.attrs.closedWithoutVerificationReason || "", "epic/epic");
        }
    });
});

const repairSectionLayouts = [
    ["plain", "Old findings.", "## Verification Plan"],
    [
        "backtick-fenced",
        "### Failed checks\n\n```text\nOld output.\n## Summary\nOld summary.\n```\n\n### Old review finding\n\nOld findings.",
        "## Verification Plan",
    ],
    [
        "tilde-fenced",
        "### Failed checks\n\n~~~~text\nOld output.\n~~~\n## Summary\nOld summary.\n~~~~\n\nOld findings.",
        "## Verification Plan",
    ],
    ["indented ATX boundary", "Old findings.", "  ##\tVerification Plan ##"],
    ["multiline setext boundary", "Old findings.", "  Verification\n Plan\n  ----\t"],
] as const;

test("a findings retry refreshes evidence and preserves other sections with plain", async () => {
    const [, oldFindings, verificationHeading] = repairSectionLayouts[0];
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(
            repo,
            "epic/04-repair-integration-findings-2",
            childAttrs(4, { status: "draft" }),
            (await checkoutPlanDocuments.open(repo).load(repairName))!.body
                .replace("Old findings.", oldFindings)
                .replace("## Verification Plan", verificationHeading),
        );
        const newestName = "epic/04-repair-integration-findings-2";
        const before = await checkoutPlanDocuments.open(repo).load(newestName);
        const older = await checkoutPlanDocuments.open(repo).load(repairName);
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        const { hostedSession } = gateSession();
        hostedSession.setInteractionAdapter({
            requestInteraction: async (request) => {
                assertEquals(request.type, "select");
                assertEquals(
                    (await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.epicIntegrationReview?.round,
                    3,
                );
                return { outcome: "selected", value: "repair" };
            },
        });
        const result = await runHostedEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks({ kind: "completed", exitCode: 1, output: "New check failure $& $` $'" }),
        });
        assertEquals(result.kind, "findings");
        if (result.kind !== "findings") throw new Error("Expected retry findings");
        assertEquals(result.repairChild.childPlanName, newestName);
        const location = await checkoutPlanLocations.inspect(repo, newestName);
        const after = location.plan;
        assertEquals(after?.markdown.split("---")[1], before?.markdown.split("---")[1]);
        assertStringIncludes(after?.body || "", head);
        assertStringIncludes(after?.body || "", "New check failure $& $` $'");
        for (const note of [
            "Keep this context note.",
            "Keep my objective.",
            "Keep my checks.",
            "Keep my inline note.",
        ]) {
            assertStringIncludes(after?.body || "", note);
        }
        for (const stale of ["Old findings.", "Old output.", "Old summary.", "### Old review finding"]) {
            assertEquals(after!.body.includes(stale), false);
        }
        const expectedBody = before!.body.replace("old-commit", head).replace(`## Findings\n\n${oldFindings}\n\n`, "");
        const start = after!.body.indexOf("## Findings\n");
        const end = after!.body.indexOf(verificationHeading, start);
        assertEquals(after!.body.slice(0, start) + after!.body.slice(end), expectedBody);
        assertEquals((await checkoutPlanDocuments.open(repo).load(repairName))?.markdown, older?.markdown);
        assertEquals((await checkoutPlanDocuments.open(repo).children("epic")).length, 4);
    });
});

for (const [layout, oldFindings, verificationHeading] of repairSectionLayouts.slice(1)) {
    test(`a findings retry refreshes evidence and preserves other sections with ${layout}`, () => {
        const beforeBody = [
            "# Repair integration findings",
            "",
            "## Context",
            "",
            "The integration gate checked the Epic branch `epic/epic` at `old-commit` and found the problems below. Keep my inline note.",
            "Keep this context note.",
            "",
            "## Objective",
            "",
            "Keep my objective.",
            "",
            "## Findings",
            "",
            oldFindings,
            "",
            verificationHeading,
            "",
            "Keep my checks.",
            "",
        ].join("\n");
        const head = "abc1234567890";
        const afterBody = updateRepairFindings(beforeBody, {
            branch: "epic/epic",
            commit: head,
            findingsMarkdown: "### Failed checks\n\n```text\nNew check failure $& $` $'\n```",
        });
        assertStringIncludes(afterBody, head);
        assertStringIncludes(afterBody, "New check failure $& $` $'");
        for (const note of [
            "Keep this context note.",
            "Keep my objective.",
            "Keep my checks.",
            "Keep my inline note.",
        ]) {
            assertStringIncludes(afterBody, note);
        }
        for (const stale of ["Old findings.", "Old output.", "Old summary.", "### Old review finding"]) {
            assertEquals(afterBody.includes(stale), false);
        }
        const expectedBody = beforeBody.replace("old-commit", head).replace(`## Findings\n\n${oldFindings}\n\n`, "");
        const start = afterBody.indexOf("## Findings\n");
        const end = afterBody.indexOf(verificationHeading, start);
        assertEquals(afterBody.slice(0, start) + afterBody.slice(end), expectedBody);
    });
}

test("failing Epic gate retries add and refresh missing evidence in an amended repair draft", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const authored = [
            "# Repair notes",
            "",
            "## Why this needs work",
            "",
            "Keep all of these plans, checks, and notes.",
            "",
            "```markdown",
            "## Findings",
            "The integration gate checked the Epic branch `example` at `example` and found the problems below.",
            "```",
            "",
            "## Checks I wrote",
            "",
            "- Keep this check.",
        ].join("\n");
        const example = "~~~text\nAn unfinished authored example.";
        await writePlan(repo, repairName, childAttrs(3, { status: "draft" }), `${authored}\n\n${example}`);
        const original = await checkoutPlanDocuments.open(repo).load(repairName);
        if (!original) throw new Error("Expected the saved repair draft.");
        let previousCommit: string | undefined;
        let previousOutput: string | undefined;
        for (const output of ["First new failure", "Second new failure"]) {
            const ref = "refs/heads/epic/epic";
            const base = await git(repo, ["rev-parse", ref]);
            const tree = await git(repo, ["rev-parse", `${base}^{tree}`]);
            const head = await git(repo, ["commit-tree", tree, "-p", base, "-m", output]);
            await git(repo, ["update-ref", ref, head, base]);
            const { hostedSession } = gateSession();
            hostedSession.setInteractionAdapter({
                requestInteraction: () => ({ outcome: "selected", value: "repair" }),
            });
            const result = await runHostedEpicIntegrationGate({
                hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                semanticReviewPort: scriptedReviewer({ approved: true }),
                localCIPort: scriptedChecks({ kind: "completed", exitCode: 1, output }),
            });
            if (result.kind !== "findings") throw new Error(`Expected retry findings, got ${result.kind}.`);
            assertEquals(result.repairChild.childPlanName, repairName);
            const saved = (await checkoutPlanLocations.inspect(repo, repairName)).plan;
            if (!saved) throw new Error("Expected the refreshed repair draft.");
            assertEquals(saved.markdown.split("---")[1], original.markdown.split("---")[1]);
            assertEquals(saved.attrs.planId, original.attrs.planId);
            assertEquals(saved.attrs.status, "draft");
            assertEquals(saved.body.startsWith(authored), true);
            assertEquals(saved.body.trimEnd().endsWith(example), true);
            const evidence = saved.body.slice(authored.length);
            assertEquals(evidence.match(/^## Findings$/gm)?.length, 1);
            assertStringIncludes(evidence, `checked the Epic branch \`epic/epic\` at \`${head}\``);
            assertStringIncludes(evidence, output);
            if (previousCommit && previousOutput) {
                assertEquals(evidence.includes(previousCommit), false);
                assertEquals(evidence.includes(previousOutput), false);
            }
            assertEquals((await checkoutPlanDocuments.open(repo).children("epic")).length, 3);
            previousCommit = head;
            previousOutput = output;
        }
    });
});

test("a passing retry can close a repair draft already published on the Epic branch", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const original = await checkoutPlanDocuments.open(repo).load(repairName);
        await git(repo, ["switch", "epic/epic"]);
        await git(repo, ["add", `docs/plans/${repairName}.md`]);
        await git(repo, ["commit", "-m", "Publish repair draft"]);
        await git(repo, ["switch", "main"]);
        await writePlan(
            repo,
            repairName,
            childAttrs(3, { status: "draft" }),
            `${original?.body}\nKeep my local note.\n`,
        );
        const result = await runHostedEpicIntegrationGate({
            hostedSession: gateSession().hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result.kind, "passed");
        const closed = (await checkoutPlanLocations.inspect(repo, repairName)).plan;
        assertEquals(closed?.attrs.status, "closed_without_verification");
        assertEquals(closed?.body, `${original?.body}\nKeep my local note.\n`);
        assertEquals((await reconcileEpicDelivery(repo, "epic")).state?.allSettled, true);
    });
});

test("preparing an anonymous repair draft preserves its assigned ID and local prose", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const attrs = childAttrs(3, { status: "draft" });
        delete attrs.planId;
        await git(repo, ["switch", "epic/epic"]);
        await writePlan(repo, repairName, attrs, "# Published repair draft");
        await git(repo, ["add", `docs/plans/${repairName}.md`]);
        await git(repo, ["commit", "-m", "Publish anonymous repair draft"]);
        await git(repo, ["switch", "main"]);
        await writePlan(repo, repairName, attrs, "# Locally amended repair draft");
        const before = await checkoutPlanLocations.inspect(repo, repairName);
        assertEquals(before.planningNotStarted, true);
        assertEquals(before.plan?.attrs.planId, undefined);
        const result = await runHostedEpicIntegrationGate({
            hostedSession: gateSession().hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result.kind, "passed");
        const closed = await checkoutPlanLocations.inspect(repo, repairName);
        assertEquals(Boolean(closed.plan?.attrs.planId), true);
        assertEquals(closed.plan?.attrs.status, "closed_without_verification");
        assertEquals(closed.plan?.body, before.plan?.body);
    });
});

test("an anonymous branch repair draft with different authored metadata blocks the gate", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const attrs = childAttrs(3, { status: "draft" });
        delete attrs.planId;
        await git(repo, ["switch", "epic/epic"]);
        await writePlan(repo, repairName, attrs, "# Published repair draft");
        await git(repo, ["add", `docs/plans/${repairName}.md`]);
        await git(repo, ["commit", "-m", "Publish another anonymous repair draft"]);
        const head = await git(repo, ["rev-parse", "HEAD"]);
        await git(repo, ["switch", "main"]);
        await writePlan(
            repo,
            repairName,
            { ...attrs, createdAt: "2026-02-01T00:00:00.000Z" },
            "# Independently authored repair draft",
        );
        const { hostedSession } = gateSession();
        const reviewCalls: string[] = [];
        hostedSession.setInteractionAdapter({
            requestInteraction: () => {
                reviewCalls.push("review");
                return { outcome: "canceled" };
            },
        });
        const result = await runHostedEpicIntegrationGate({
            hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks(PASSING_CHECKS),
        });
        assertEquals(result.kind, "not_ready");
        assertEquals(reviewCalls, []);
        assertEquals(await git(repo, ["rev-parse", "epic/epic"]), head);
        const draft = (await checkoutPlanLocations.inspect(repo, repairName)).plan;
        assertEquals(draft?.attrs.planId, undefined);
        assertEquals(draft?.body.trim(), "# Independently authored repair draft");
    });
});

test("preserving a repair draft refuses edits made after its checkout was prepared", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "epic/epic"]);
        await git(repo, ["add", `docs/plans/${repairName}.md`]);
        await git(repo, ["commit", "-m", "Publish repair draft"]);
        await git(repo, ["switch", "main"]);
        await writePlan(repo, repairName, childAttrs(3, { status: "draft" }), "# Locally amended repair draft");
        const observed = await checkoutWorkflowPreparation.observeRepairDraft(repo, repairName);
        assertEquals(observed.location.planningNotStarted, true);
        assertEquals(observed.location.publishedSnapshot, false);

        const prepared = await checkoutPlanning.prepareSession({ projectRoot: repo, planName: repairName });
        const plan = prepared.plan;
        if (!plan) throw new Error("Expected the repair draft in its planning checkout.");
        const edited = plan.markdown + "\nPreserve my latest edit.\n";
        await fsWriteFile(plan.path, edited);

        await assertRejects(() => observed.preserve(prepared), StalePlanWriteError);
        assertEquals(await fsReadFile(plan.path, "utf8"), edited);
    });
});

test("a started repair in its registered document blocks retry despite a draft on the branch", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "epic/epic"]);
        await git(repo, ["add", `docs/plans/${repairName}.md`]);
        await git(repo, ["commit", "-m", "Repair draft"]);
        await git(repo, ["switch", "main"]);
        await checkoutPlanning.prepareSession({ projectRoot: repo, planName: repairName });
        await recordPlanEvent({ cwd: repo, planName: repairName, event: "review_approved", currentStatus: "draft" });
        assertEquals((await reconcileEpicDelivery(repo, "epic")).gateRetryReady, false);
    });
});

for (const branchStatus of ["approved", "verified"]) {
    test(`a stale primary draft does not hide a ${branchStatus} repair on the Epic branch`, async () => {
        const { repo, repairName } = await epicWithOpenRepairDraft();
        return await withRetainedPlanFixture(repo, async () => {
            const primaryDraft = (await checkoutPlanDocuments.open(repo).load(repairName))!.markdown;
            await git(repo, ["switch", "epic/epic"]);
            await writePlan(repo, repairName, childAttrs(3, { status: branchStatus }), "# Branch repair");
            await git(repo, ["add", `docs/plans/${repairName}.md`]);
            await git(repo, ["commit", "-m", "Advance repair on branch"]);
            await git(repo, ["switch", "main"]);
            await fsWriteFile(join(repo, `docs/plans/${repairName}.md`), primaryDraft);
            const reconciled = await reconcileEpicDelivery(repo, "epic");
            assertEquals(reconciled.state?.children.find((child) => child.name === repairName)?.status, branchStatus);
            assertEquals(reconciled.gateRetryReady, false);
            assertEquals(reconciled.gateReady, branchStatus === "verified");
        });
    });
}

test("a paused retry leaves the Epic and its repair draft unchanged", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const before = await checkoutPlanDocuments.open(repo).load(repairName);
        const result = await runHostedEpicIntegrationGate({
            hostedSession: gateSession().hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: scriptedChecks({ kind: "canceled", output: "Canceled" }),
        });
        assertEquals(result.kind, "paused");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "implemented");
        assertEquals((await checkoutPlanDocuments.open(repo).load(repairName))?.markdown, before?.markdown);
    });
});

test("a branch move during retry leaves the repair draft unchanged", async () => {
    const { repo, repairName } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const before = await checkoutPlanDocuments.open(repo).load(repairName);
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        const result = await runHostedEpicIntegrationGate({
            hostedSession: gateSession().hostedSession,
            projectRoot: repo,
            epicPlanName: "epic",
            semanticReviewPort: scriptedReviewer({ approved: true }),
            localCIPort: {
                run: async () => {
                    const moved = await git(repo, ["commit-tree", `${head}^{tree}`, "-p", head, "-m", "Branch moved"]);
                    await git(repo, ["update-ref", "refs/heads/epic/epic", moved, head]);
                    return PASSING_CHECKS;
                },
            },
        });
        assertEquals(result.kind, "not_ready");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.status, "implemented");
        assertEquals((await checkoutPlanDocuments.open(repo).load(repairName))?.markdown, before?.markdown);
    });
});

test("a findings retry cannot refresh a repair draft replaced while the gate waits for the user", async () => {
    const { repo } = await epicWithOpenRepairDraft();
    return await withRetainedPlanFixture(repo, async () => {
        const repairName = "epic/04-repair-integration-findings-2";
        await writePlan(
            repo,
            repairName,
            childAttrs(4, { status: "draft" }),
            "# Existing repair\n\n## Findings\n\nSame prose.\n",
        );
        const documents = checkoutPlanDocuments.open(repo);
        const before = await documents.load(repairName);
        if (!before) throw new Error("Expected an observed repair draft");
        const moved = join(repo, "docs/plans/epic/03-repair-renamed.md");
        const { hostedSession } = gateSession();
        let replacementMarkdown = "";
        hostedSession.setInteractionAdapter({
            requestInteraction: async () => {
                await rename(before.path, moved);
                await writePlan(
                    repo,
                    repairName,
                    childAttrs(4, { status: "draft", planId: "replacement-repair" }),
                    before.body,
                );
                replacementMarkdown = (await documents.load(repairName))?.markdown || "";
                return { outcome: "selected", value: "repair" };
            },
        });
        await rejects(
            () =>
                runHostedEpicIntegrationGate({
                    hostedSession,
                    projectRoot: repo,
                    epicPlanName: "epic",
                    semanticReviewPort: scriptedReviewer({ approved: true }),
                    localCIPort: scriptedChecks({ kind: "completed", exitCode: 1, output: "New check failure" }),
                }),
            /Repair child .* changed/,
        );
        assertEquals((await documents.load(repairName))?.attrs.planId, "replacement-repair");
        assertEquals((await documents.load(repairName))?.markdown, replacementMarkdown);
        assertEquals(await fsReadFile(moved, "utf8"), before.markdown);
    });
});

for (const replace of [false, true]) {
    test(`a passing gate leaves a repair draft ${replace ? "replaced" : "edited"} during Code Review open`, async () => {
        const { repo, repairName } = await epicWithOpenRepairDraft();
        return await withRetainedPlanFixture(repo, async () => {
            await setCustomSetting("codereview", "always", "project", repo);
            const documents = checkoutPlanDocuments.open(repo);
            const before = await documents.load(repairName);
            if (!before) throw new Error("Expected a repair draft to review");
            const moved = join(repo, "docs/plans/epic/03-repair-renamed.md");
            const { hostedSession } = gateSession();
            let editedMarkdown = "";
            hostedSession.setInteractionAdapter({
                requestInteraction: async (request) => {
                    assertEquals(request.type, "code_review");
                    if (replace) {
                        await rename(before.path, moved);
                        await writePlan(
                            repo,
                            repairName,
                            childAttrs(3, {
                                status: "draft",
                                planId: "replacement-repair",
                            }),
                            before.body,
                        );
                    } else {
                        await fsWriteFile(before.path, before.markdown + "\nA new note while reviewing.\n");
                    }
                    editedMarkdown = (await documents.load(repairName))?.markdown || "";
                    return { outcome: "accepted", _meta: { approved: true } };
                },
            });
            const options = {
                hostedSession,
                projectRoot: repo,
                epicPlanName: "epic",
                localCIPort: scriptedChecks(PASSING_CHECKS),
            };
            const result = await runHostedEpicIntegrationGate({
                ...options,
                semanticReviewPort: scriptedReviewer({ approved: true }),
            });
            assertEquals(result.kind, "not_ready");
            if (result.kind !== "not_ready") throw new Error("Expected stale review evidence");
            assertStringIncludes(result.reason, repairName);
            assertEquals((await documents.load("epic"))?.attrs.status, "implemented");
            assertEquals((await documents.load(repairName))?.attrs.status, "draft");
            assertEquals((await documents.load(repairName))?.markdown, editedMarkdown);
            if (replace) {
                assertEquals((await documents.load(repairName))?.attrs.planId, "replacement-repair");
                assertEquals(await fsReadFile(moved, "utf8"), before.markdown);
            }
        });
    });
}
