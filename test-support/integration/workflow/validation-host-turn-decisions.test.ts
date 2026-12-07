import { openCheckoutWorkflow } from "@runwield/workflow/checkout";
import { seedPlan, seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import { writeFile as fsWriteFile, readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertExists, assertStringIncludes } from "../../assertions.ts";
import { notDeepStrictEqual as assertNotEquals } from "node:assert/strict";
import { join } from "node:path";

import { getExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { captureWorktreeTree } from "@runwield/project-runtime/git-snapshot";
import { getWorktreeReviewDiff } from "@runwield/project-runtime/git-snapshot";
import { candidateIdentity } from "@runwield/workflow/decisions";
import { makeValidationCheckpoint, applyRoundFindings, createLedger } from "@runwield/workflow/state";
import { CI_REPAIR_CYCLES, SEMANTIC_REVIEW_CYCLES } from "@runwield/workflow/decisions";
import { complete, coverage, type HostFixture, hostFixture, hostRequest } from "./testing/validation-host-fixture.ts";
import { sessionScript } from "../../../src/testing/validation-session-script.ts";

function validationLogPath(prompt: string): string {
    const path = prompt.match(/Full validation output saved to (.+\.log)\./)?.[1];
    assertExists(path);
    return path;
}

async function promptWithLogPlaceholder(prompt: string): Promise<string> {
    const path = validationLogPath(prompt);
    // Separate runs retain their own readable logs; the surrounding guidance must match.
    await fsReadFile(path, "utf8");
    return prompt.replace(path, "<validation-log>");
}

async function pastReviewLimit(fixture: HostFixture) {
    await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
    const plan = await fixture.plan();
    const ledger = applyRoundFindings(
        createLedger(),
        [
            {
                title: "Value",
                resolved: false,
                requirement: "Value",
                evidence: "Missing",
            },
        ],
        1,
    ).ledger;
    await seedPlanState(
        fixture.cwd,
        "p",
        {
            validationPhase: "semantic",
            validationSemanticRounds: SEMANTIC_REVIEW_CYCLES,
            validationCheckpoint: makeValidationCheckpoint({
                attemptId: fixture.id,
                generation: "round-limit",
                status: "implemented",
                phase: "semantic",
                state: "ready",
                reviewState: {
                    semanticRound: SEMANTIC_REVIEW_CYCLES,
                    reviewLedger: ledger,
                    repairBaselineTree: await captureWorktreeTree(fixture.cwd),
                    lastRepairReport: "Fixed the value.",
                },
            }),
        },
        plan.attrs,
        { expectedRevision: plan.revision, expectedControllerRevision: plan.controllerRevision },
    );
}
test("round-limit continue is durable and accepts the next reviewer without another decision", async () => {
    const fixture = await hostFixture();
    try {
        await pastReviewLimit(fixture);
        const decision = hostRequest(await fixture.processTurn(), "decision");
        assertEquals(
            decision.interaction.options?.map((option) => option.value),
            ["continue", "engineer_follow_up", "code_review", "stop"],
        );
        const reviewer = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: decision.identity,
                answer: { outcome: "selected", value: "continue" },
            }),
            "reviewer",
        );
        assertEquals(reviewer.reviewMode, "verify");
        const workflow = await openCheckoutWorkflow({
            cwd: fixture.root,
            planName: "p",
            planId: (await fixture.plan()).attrs.planId,
        });
        const progress = await workflow.readProgress();
        assertEquals(progress?.pendingAction, {
            kind: "reviewer",
            identity: { attemptId: reviewer.identity.attemptId, generation: reviewer.identity.generation },
            semanticRound: reviewer.identity.semanticRound,
            correctionCount: reviewer.identity.correctionCount,
        });
        const reread = hostRequest(await fixture.processTurn(), "reviewer");
        assertEquals(reread.identity, reviewer.identity);
        const result = await fixture.processTurn({
            kind: "reviewer",
            identity: reread.identity,
            coverage: coverage(reread),
            outcome: { approved: true, findings: [{ id: "R1-1", title: "Value", status: "fix_confirmed" }] },
        });
        assertEquals(result.kind, "host_request");
        assertEquals(await fixture.ciCount(), 0);
    } finally {
        await fixture.close();
    }
});
test("round-limit stop preserves passing tests and findings like the Session answer", async () => {
    const host = await hostFixture();
    const core = await hostFixture();
    try {
        await pastReviewLimit(host);
        await pastReviewLimit(core);
        const decision = hostRequest(await host.processTurn(), "decision");
        assertEquals(hostRequest(await host.processTurn(), "decision").identity, decision.identity);
        const before = (await host.plan()).attrs.validationCheckpoint?.reviewState;
        const result = await host.processTurn({
            kind: "decision",
            identity: decision.identity,
            answer: { outcome: "selected", value: "stop" },
        });
        const session = await sessionScript(core, {
            outcomes: [],
            answer: () => ({ outcome: "selected", value: "stop" }),
        });
        assertEquals(result.kind, "paused");
        assertEquals(session.result.kind, "paused");
        assertEquals((await host.plan()).attrs.validationCheckpoint?.reviewState, before);
        assertEquals(
            (await host.plan()).attrs.validationCheckpoint?.reviewState,
            (await core.plan()).attrs.validationCheckpoint?.reviewState,
        );
        assertEquals(await host.ciCount(), 0);
        assertEquals(await core.ciCount(), 0);
        const nextDecision = hostRequest(await host.processTurn(), "decision");
        assertNotEquals(nextDecision.identity, decision.identity);
        const reviewer = hostRequest(
            await host.processTurn({
                kind: "decision",
                identity: nextDecision.identity,
                answer: { outcome: "selected", value: "continue" },
            }),
            "reviewer",
        );
        const outcome = {
            approved: true,
            findings: [{ id: "R1-1", title: "Value", status: "fix_confirmed" as const }],
        };
        assertEquals(
            (
                await host.processTurn({
                    kind: "reviewer",
                    identity: reviewer.identity,
                    coverage: coverage(reviewer),
                    outcome,
                })
            ).kind,
            "host_request",
        );
        const restarted = await sessionScript(core, {
            outcomes: [outcome],
            answer: () => ({ outcome: "selected", value: "continue" }),
        });
        // Core continues to its human delivery gate; the host saves the human delivery wait.
        assertEquals(restarted.result.kind, "paused");
        assertEquals((await core.plan()).attrs.status, "reviewed");
        assertEquals(await host.lifecycle(), await core.lifecycle());
        assertEquals(
            (await host.evidence()).map(({ kind, outcome }) => ({ kind, outcome })),
            (await core.evidence()).map(({ kind, outcome }) => ({ kind, outcome })),
        );
        assertEquals(
            (await host.plan()).attrs.validationCheckpoint?.reviewState,
            (await core.plan()).attrs.validationCheckpoint?.reviewState,
        );
    } finally {
        await host.close();
        await core.close();
    }
});
test("missing validation command asks the same question and saves the answer before CI", async () => {
    const fixture = await hostFixture({ command: null });
    try {
        await fsWriteFile(join(fixture.cwd, "marker"), "fixed");
        const decision = hostRequest(await fixture.processTurn(), "decision");
        assertEquals(decision.interaction.type, "text");
        assertEquals(decision.interaction.allowEmpty, false);
        assertEquals(await fixture.ciCount(), 0);
        const checkpoint = JSON.stringify((await fixture.plan()).attrs.validationCheckpoint);
        assertEquals(
            (
                await fixture.processTurn({
                    kind: "decision",
                    identity: { ...decision.identity, generation: "stale" },
                    answer: { outcome: "text", value: "sh verify.sh" },
                })
            ).kind,
            "failed",
        );
        assertEquals(JSON.stringify((await fixture.plan()).attrs.validationCheckpoint), checkpoint);
        const answer = {
            kind: "decision" as const,
            identity: decision.identity,
            answer: { outcome: "text", value: "sh verify.sh" },
        };
        const reviewer = hostRequest(await fixture.processTurn(answer), "reviewer");
        const replayed = await fixture.processTurn({
            ...answer,
            answer: { value: answer.answer.value, outcome: "text" },
        });
        assertEquals(hostRequest(replayed, "reviewer").identity, reviewer.identity);
        assertEquals(
            (await fixture.processTurn({ ...answer, answer: { outcome: "text", value: "exit 1" } })).kind,
            "failed",
        );
        assertEquals(getExactProjectCustomSetting("verification_command", fixture.cwd), "sh verify.sh");
        assertEquals(await fixture.ciCount(), 1);
    } finally {
        await fixture.close();
    }
});
for (const answer of ["retry", "engineer_follow_up", "stop"] as const) {
    test(`CI exhaustion resumes ${answer} at the original prompt without running CI first`, async () => {
        const host = await hostFixture({ attrs: { validationCiAttempts: CI_REPAIR_CYCLES } });
        const core = await hostFixture({ attrs: { validationCiAttempts: CI_REPAIR_CYCLES } });
        try {
            const decision = hostRequest(await host.processTurn(), "decision");
            const checkpoint = (await host.plan()).attrs.validationCheckpoint;
            assertExists(checkpoint?.pendingCiDecision);
            assertEquals(checkpoint.pendingCiDecision.ciAttempts, CI_REPAIR_CYCLES);
            assertEquals(
                decision.interaction.options?.map((option) => option.value),
                ["engineer_follow_up", "retry", "stop"],
            );
            const before = (await host.evidence()).filter((entry) => entry.kind === "ci").length;
            const response = {
                kind: "decision" as const,
                identity: decision.identity,
                answer: { outcome: "selected", value: answer },
            };
            let result = await host.processTurn(response);
            let selection = 0;
            const sessionPrompts: string[] = [];
            const session = await sessionScript(core, {
                outcomes: [],
                repairCompleted: false,
                answer: (request) => {
                    sessionPrompts.push(request.prompt);
                    if (request.type === "text") return { outcome: "text", value: "Fix the new value." };
                    return { outcome: "selected", value: selection++ === 0 ? answer : "stop" };
                },
            });
            assertNotEquals(validationLogPath(decision.interaction.prompt), validationLogPath(sessionPrompts[0]));
            assertEquals(
                await promptWithLogPlaceholder(decision.interaction.prompt),
                await promptWithLogPlaceholder(sessionPrompts[0]),
            );
            if (answer === "engineer_follow_up") {
                const text = hostRequest(result, "decision");
                assertEquals(text.interaction.type, "text");
                result = await host.processTurn({
                    kind: "decision",
                    identity: text.identity,
                    answer: { outcome: "text", value: "Fix the new value." },
                });
                const repair = hostRequest(result, "repair");
                assertEquals(await host.lifecycle(), await core.lifecycle());
                assertStringIncludes(repair.prompt, "Fix the new value.");
                assertStringIncludes(repair.prompt, "Latest failed CI run:");
                const waiting = (await host.plan()).attrs.validationCheckpoint;
                assertEquals(waiting?.repairGeneration, repair.repairGeneration);
                const bytes = await host.checkpointBytes();
                assertEquals(
                    (
                        await host.processTurn({
                            kind: "task_completed",
                            identity: { ...repair.identity, repairGeneration: "wrong" },
                            report: "wrong",
                        })
                    ).kind,
                    "failed",
                );
                assertEquals(await host.checkpointBytes(), bytes);
                const count = await host.ciCount();
                const repeated = hostRequest(await host.processTurn(), "repair");
                assertEquals(repeated.identity, repair.identity);
                assertEquals(await host.ciCount(), count);
                // A completed follow-up reruns CI once. Repeating its receipt runs nothing.
                await fsWriteFile(join(host.cwd, "marker"), "fixed");
                const afterRepair = hostRequest(await host.processTurn(complete(repair)), "reviewer");
                assertEquals(await host.ciCount(), count + 1);
                const evidence = await host.evidence();
                const afterRepeat = hostRequest(await host.processTurn(complete(repair)), "reviewer");
                assertEquals(afterRepeat.identity, afterRepair.identity);
                assertEquals(await host.ciCount(), count + 1);
                assertEquals(await host.evidence(), evidence);
            } else if (answer === "retry") hostRequest(result, "decision");
            else assertEquals(result.kind, "paused");
            // Compare at the answer boundary, before the explicit follow-up completion above.
            assertEquals(before, 1);
            assertEquals(
                (await core.evidence()).filter((entry) => entry.kind === "ci").length,
                answer === "retry" ? 2 : 1,
            );
            assertEquals(session.result.kind, "paused");
            const expectedHostCi = answer === "engineer_follow_up" ? 2 : answer === "retry" ? 2 : 1;
            assertEquals((await host.evidence()).filter((entry) => entry.kind === "ci").length, expectedHostCi);
            if (answer === "stop") {
                const pausedCheckpoint = await host.checkpointBytes();
                const pausedEvidence = await host.evidence();
                assertEquals(await host.processTurn(response), result);
                assertEquals(await host.checkpointBytes(), pausedCheckpoint);
                assertEquals(await host.evidence(), pausedEvidence);
                assertEquals(await host.ciCount(), before);

                const refreshed = hostRequest(await host.processTurn(), "decision");
                assertNotEquals(refreshed.identity, decision.identity);
                assertEquals((await host.evidence()).filter((entry) => entry.kind === "ci").length, before + 1);
                assertEquals(await host.processTurn(response), result);
                assertEquals(await host.ciCount(), before + 1);
            }
        } finally {
            await host.close();
            await core.close();
        }
    });
}

test("replaying Close preserves the Code Review pause until a fresh advance", async () => {
    const host = await hostFixture({ attrs: { status: "reviewed", humanReviewMode: "ask" } });
    try {
        const prompt = hostRequest(await host.processTurn(), "decision");
        assertEquals(
            prompt.interaction.options?.some((option) => option.value === "close"),
            true,
        );
        const response = {
            kind: "decision" as const,
            identity: prompt.identity,
            answer: { outcome: "selected", value: "close" },
        };
        const paused = await host.processTurn(response);
        assertEquals(paused.kind, "paused");
        const checkpoint = await host.checkpointBytes();
        assertEquals(await host.processTurn(response), paused);
        assertEquals(await host.checkpointBytes(), checkpoint);
        const refreshed = hostRequest(await host.processTurn(), "decision");
        assertNotEquals(refreshed.identity, prompt.identity);
        assertEquals(await host.ciCount(), 0);
    } finally {
        await host.close();
    }
});

test("round-limit human takeover stops at reviewed without a human or publication turn", async () => {
    const fixture = await hostFixture();
    try {
        await pastReviewLimit(fixture);
        const decision = hostRequest(await fixture.processTurn(), "decision");
        const result = await fixture.processTurn({
            kind: "decision",
            identity: decision.identity,
            answer: { outcome: "selected", value: "code_review" },
        });
        const review = hostRequest(result, "decision");
        assertEquals(review.interaction.type, "code_review");
        const plan = await fixture.plan();
        assertEquals(plan.attrs.status, "reviewed");
        assertEquals(plan.attrs.humanReviewMode, "always");
        assertEquals(plan.attrs.humanReviewDecision, null);
        assertEquals(
            (await fixture.evidence()).map(({ kind, outcome }) => ({ kind, outcome })),
            [
                {
                    kind: "ai-skip",
                    outcome: "Human takeover",
                },
            ],
        );
        assertEquals(await fixture.ciCount(), 0);
        // Reviewing unchanged code against a changed Plan requires a fresh displayed request.
        await seedPlan(
            fixture.cwd,
            "p",
            `${plan.markdown}\nA requirement changed.\n`,
            {},
            {
                expectedRevision: plan.revision,
            },
        );
        const stale = await fixture.processTurn({
            kind: "decision",
            identity: review.identity,
            answer: { outcome: "approved" },
        });
        assertEquals(stale.kind, "failed");
        assertEquals((await fixture.plan()).attrs.humanReviewDecision, null);
    } finally {
        await fixture.close();
    }
});
test("round-limit Engineer follow-up keeps the ledger and consumes task completion once", async () => {
    const fixture = await hostFixture();
    try {
        await pastReviewLimit(fixture);
        const decision = hostRequest(await fixture.processTurn(), "decision");
        const text = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: decision.identity,
                answer: { outcome: "selected", value: "engineer_follow_up" },
            }),
            "decision",
        );
        const repair = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: text.identity,
                answer: { outcome: "text", value: "Keep the existing finding and fix the value." },
            }),
            "repair",
        );
        assertStringIncludes(repair.prompt, "Keep the existing finding");
        assertStringIncludes(repair.prompt, "R1-1");
        assertEquals(
            (await fixture.plan()).attrs.validationCheckpoint?.reviewState?.reviewLedger.items[0].status,
            "new",
        );
        const bytes = await fixture.checkpointBytes();
        assertEquals(
            (
                await fixture.processTurn({
                    kind: "task_completed",
                    identity: { ...repair.identity, repairGeneration: "wrong" },
                    report: "wrong",
                })
            ).kind,
            "failed",
        );
        assertEquals(await fixture.checkpointBytes(), bytes);
        await fsWriteFile(join(fixture.cwd, "implementation.ts"), "export const value = 2; // follow-up repair\n");
        const nextDecision = hostRequest(await fixture.processTurn(complete(repair)), "decision");
        assertEquals(await fixture.ciCount(), 1);
        assertEquals(
            (await fixture.plan()).attrs.validationCheckpoint?.reviewState?.reviewLedger.items[0].status,
            "fix_claimed",
        );
        const evidence = await fixture.evidence();
        assertEquals(
            hostRequest(await fixture.processTurn(complete(repair)), "decision").identity,
            nextDecision.identity,
        );
        assertEquals(await fixture.ciCount(), 1);
        assertEquals(await fixture.evidence(), evidence);
    } finally {
        await fixture.close();
    }
});
test("CI exhaustion without an answer reruns CI rather than replaying the old decision", async () => {
    const fixture = await hostFixture({ attrs: { validationCiAttempts: CI_REPAIR_CYCLES } });
    try {
        hostRequest(await fixture.processTurn(), "decision");
        assertEquals(await fixture.ciCount(), 1);
        hostRequest(await fixture.processTurn(), "decision");
        assertEquals(await fixture.ciCount(), 2);
        assertEquals((await fixture.evidence()).filter((entry) => entry.kind === "ci").length, 2);
    } finally {
        await fixture.close();
    }
});

test("Retry followed by the same CI failure rejects the old decision without effects", async () => {
    const fixture = await hostFixture({ attrs: { validationCiAttempts: CI_REPAIR_CYCLES } });
    try {
        const first = hostRequest(await fixture.processTurn(), "decision");
        const retry = {
            kind: "decision" as const,
            identity: first.identity,
            answer: { outcome: "selected" as const, value: "retry" },
        };
        const next = hostRequest(await fixture.processTurn(retry), "decision");
        assertNotEquals(validationLogPath(next.interaction.prompt), validationLogPath(first.interaction.prompt));
        assertEquals(
            { ...next.interaction, prompt: await promptWithLogPlaceholder(next.interaction.prompt) },
            { ...first.interaction, prompt: await promptWithLogPlaceholder(first.interaction.prompt) },
        );
        assertEquals(await fixture.ciCount(), 2);
        const checkpoint = await fixture.checkpointBytes();
        const evidence = await fixture.evidence();
        const metrics = await fixture.metrics();
        assertEquals((await fixture.processTurn(retry)).kind, "failed");
        const workflow = await openCheckoutWorkflow({ cwd: fixture.root, planName: "p" });
        const attempt = await workflow.resumeAttempt();
        assertEquals(await attempt.answerInteraction(retry, { recover: true }), {
            kind: "host_request",
            request: next,
        });
        assertEquals(await fixture.checkpointBytes(), checkpoint);
        assertEquals(await fixture.evidence(), evidence);
        assertEquals(await fixture.metrics(), metrics);
        assertEquals(await fixture.ciCount(), 2);
        assertNotEquals(next.identity, first.identity);
        const text = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: next.identity,
                answer: { outcome: "selected", value: "engineer_follow_up" },
            }),
            "decision",
        );
        assertEquals(
            hostRequest(
                await fixture.processTurn({
                    kind: "decision",
                    identity: text.identity,
                    answer: { outcome: "text", value: "Fix it." },
                }),
                "repair",
            ).role,
            "reviewer-feedback-engineer",
        );
        assertEquals(await fixture.ciCount(), 2);
    } finally {
        await fixture.close();
    }
});

test("CI follow-up retains the latest failed run and candidate beside custom user feedback", async () => {
    const fixture = await hostFixture();
    try {
        await fsWriteFile(
            join(fixture.cwd, "verify.sh"),
            "#!/bin/sh\nprintf 'ci\\n' >> ci-count\nprintf 'FAILURE-RUN-%s\\n' \"$(wc -l < ci-count | tr -d ' ')\"\nexit 1\n",
        );
        let result = await fixture.processTurn();
        for (let cycle = 0; cycle < CI_REPAIR_CYCLES; cycle++) {
            const repair = hostRequest(result, "repair");
            await fsWriteFile(join(fixture.cwd, "implementation.ts"), `export const value = ${cycle + 2};\n`);
            result = await fixture.processTurn(complete(repair));
        }
        const decision = hostRequest(result, "decision");
        const pending = (await fixture.plan()).attrs.validationCheckpoint?.pendingCiDecision;
        assertExists(pending?.evidence?.candidateIdentity);
        assertEquals(
            pending.evidence.candidateIdentity,
            candidateIdentity(await getWorktreeReviewDiff(fixture.cwd, "main", "refs/heads/main"), "p"),
        );
        const latest = `FAILURE-RUN-${CI_REPAIR_CYCLES + 1}`;
        assertStringIncludes(pending.failureReason, latest);
        const latestLogPath = validationLogPath(pending.failureReason);
        assertStringIncludes(await fsReadFile(latestLogPath, "utf8"), latest);
        const receipt = (await fixture.evidence()).filter((entry) => entry.kind === "ci").at(-1);
        assertExists(receipt);
        assertStringIncludes(receipt.detail, latest);
        assertStringIncludes(receipt.detail, latestLogPath);
        assertStringIncludes(receipt.detail, pending.evidence.runId);
        assertStringIncludes(receipt.detail, pending.evidence.candidateIdentity);
        const text = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: decision.identity,
                answer: { outcome: "selected", value: "engineer_follow_up" },
            }),
            "decision",
        );
        const followUp = hostRequest(
            await fixture.processTurn({
                kind: "decision",
                identity: text.identity,
                answer: { outcome: "text", value: "Investigate publication observation timing." },
            }),
            "repair",
        );
        assertStringIncludes(followUp.prompt, latest);
        assertStringIncludes(followUp.prompt, latestLogPath);
        assertEquals(followUp.prompt.includes(`FAILURE-RUN-${CI_REPAIR_CYCLES}\n`), false);
        assertStringIncludes(followUp.prompt, "Investigate publication observation timing.");
        assertStringIncludes(followUp.prompt, pending.evidence.runId);
        assertStringIncludes(followUp.prompt, pending.evidence.candidateIdentity);
        assertEquals(await fixture.ciCount(), CI_REPAIR_CYCLES + 1);
        assertEquals(hostRequest(await fixture.processTurn(), "repair"), followUp);
        assertEquals(await fixture.ciCount(), CI_REPAIR_CYCLES + 1);
    } finally {
        await fixture.close();
    }
});
