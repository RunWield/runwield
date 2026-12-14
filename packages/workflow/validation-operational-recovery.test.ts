import { test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEquals } from "../../test-support/assertions.ts";
import { validationRecovery, type ValidationRetryPolicy } from "./validation-recovery.ts";

const defaultPolicy: ValidationRetryPolicy = {
    enabled: true,
    maxRetries: 3,
    baseDelayMs: 2_000,
    maxDelayMs: 60_000,
};

test("reads Project overrides and falls back to the native retry defaults", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "validation-retry-policy-"));
    try {
        const settingsDir = join(projectRoot, ".wld");
        await mkdir(settingsDir);
        assertEquals(validationRecovery.readRetryPolicy(projectRoot), defaultPolicy);
        const settingsPath = join(settingsDir, "settings.json");
        await writeFile(
            settingsPath,
            JSON.stringify({
                "retry.enabled": false,
                "retry.maxRetries": "2.5",
                "retry.baseDelayMs": 125,
                "retry.validation.maxDelayMs": 250,
            }),
        );
        assertEquals(validationRecovery.readRetryPolicy(projectRoot), {
            enabled: false,
            maxRetries: 2,
            baseDelayMs: 125,
            maxDelayMs: 250,
        });
        await writeFile(settingsPath, JSON.stringify({ "retry.baseDelayMs": 0 }));
        assertEquals(validationRecovery.readRetryPolicy(projectRoot).baseDelayMs, 2_000);
    } finally {
        await rm(projectRoot, { recursive: true, force: true });
    }
});

test("calculates capped exponential full jitter and honors bounded Retry-After", () => {
    const policy = { enabled: true, maxRetries: 6, baseDelayMs: 100, maxDelayMs: 1_000 };
    const providerError = {
        source: "provider",
        kind: "timeout",
        operation: "semantic_review",
        message: "timeout",
    } as const;
    const failure = validationRecovery.classify(providerError);
    assertEquals(validationRecovery.decide({ failure, attempt: 1, policy, randomUnit: 1 }).result.delayMs, 100);
    assertEquals(validationRecovery.decide({ failure, attempt: 5, policy, randomUnit: 1 }).result.delayMs, 1_000);
    assertEquals(validationRecovery.decide({ failure, attempt: 3, policy, randomUnit: 0.5 }).result.delayMs, 200);
    const retryAfter = (seconds: number) => validationRecovery.classify({ ...providerError, retryAfter: seconds });
    assertEquals(
        validationRecovery.decide({ failure: retryAfter(0.25), attempt: 3, policy, randomUnit: 0.5 }).result.delayMs,
        250,
    );
    assertEquals(
        validationRecovery.decide({ failure: retryAfter(1.25), attempt: 3, policy, randomUnit: 0.5 }).result.delayMs,
        200,
    );
    assertEquals(
        validationRecovery.decide({
            failure: retryAfter(61),
            attempt: 3,
            policy: { ...policy, maxDelayMs: 65_000 },
            randomUnit: 0.5,
        }).result.delayMs,
        200,
    );
});

test("retries below the budget and pauses at the limit or when disabled", () => {
    const failure = validationRecovery.classify({
        source: "provider",
        kind: "timeout",
        operation: "semantic_review",
        message: "timeout",
    });
    const retry = validationRecovery.decide({
        failure,
        attempt: 2,
        policy: defaultPolicy,
        randomUnit: 0.5,
    });
    assertEquals(retry.action, "retry");
    assertEquals(retry.result.delayMs, 2_000);
    assertEquals(retry.result.attempt, 2);
    assertEquals(retry.result.maxAttempts, 3);

    const spent = validationRecovery.decide({
        failure,
        attempt: 3,
        policy: defaultPolicy,
    });
    assertEquals(spent.action, "pause");
    assertEquals(spent.result.kind, "retry_later");
    assertEquals(spent.result.attempt, 3);
    assertEquals(spent.result.maxAttempts, 3);
    assertEquals(spent.result.delayMs, undefined);

    const disabled = validationRecovery.decide({
        failure,
        attempt: 1,
        policy: { ...defaultPolicy, enabled: false },
    });
    assertEquals(disabled.action, "pause");
    assertEquals(disabled.result.kind, "retry_later");
    assertEquals(disabled.result.attempt, 1);
    assertEquals(disabled.result.delayMs, undefined);
});

test("transient Reviewer failures use jittered backoff without consuming semantic rounds", () => {
    const retry = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "provider",
            kind: "timeout",
            operation: "semantic_review",
            message: "Reviewer timed out",
        }),
        attempt: 1,
        correctionAttempt: 1,
        nextPhase: "semantic",
        policy: defaultPolicy,
        randomUnit: 0.5,
    });

    assertEquals(retry.action, "retry");
    if (retry.action !== "retry") throw new Error("Reviewer timeout should retry.");
    assertEquals(retry.result.kind, "retry_later");
    assertEquals(retry.result.nextPhase, "semantic");
    assertEquals(retry.result.attempt, 1);
    assertEquals(retry.result.maxAttempts, 3);
    assertEquals(retry.delayMs, 1_000);
});

test("correctable Reviewer failures stay in the same session with structured feedback", () => {
    const correction = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "reviewer_protocol",
            kind: "missing_review_complete",
            operation: "semantic_review",
            message: "Reviewer ended without review_complete.",
            required: "Call review_complete with the review result.",
        }),
        attempt: 1,
        correctionAttempt: 1,
        nextPhase: "semantic",
        policy: defaultPolicy,
    });

    assertEquals(correction.action, "correct");
    assertEquals(correction.result.kind, "agent_correction");
    assertEquals(correction.result.action, "correct_agent_output");
    assertEquals(correction.result.message, "Call review_complete with the review result.");
    assertEquals(correction.result.nextPhase, "semantic");
    assertEquals(correction.result.attempt, 1);
});

test("a missing optional Reviewer entity replans in the same session", () => {
    const correction = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "reviewer_protocol",
            kind: "missing_optional_entity",
            operation: "semantic_review",
            message: "The requested review item does not exist.",
            field: "review_diff",
            required: "List the available items and continue without the missing item.",
        }),
        attempt: 1,
        correctionAttempt: 1,
        nextPhase: "semantic",
        policy: defaultPolicy,
    });

    assertEquals(correction.action, "correct");
    assertEquals(correction.result.kind, "agent_correction");
    assertEquals(correction.result.action, "correct_agent_output");
    assertEquals(correction.result.nextPhase, "semantic");
});

test("maps correctable, missing-information, and fatal failures to separate actions", () => {
    const correctable = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "reviewer_protocol",
            kind: "missing_review_complete",
            operation: "semantic_review",
            message: "missing",
            required: "call review_complete",
        }),
        attempt: 1,
        policy: defaultPolicy,
    });
    assertEquals(correctable.action, "correct");
    assertEquals(correctable.result.delayMs, undefined);

    const missing = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "validation_state",
            kind: "plan_missing",
            operation: "validation_state",
            message: "missing",
        }),
        attempt: 1,
        policy: defaultPolicy,
    });
    assertEquals(missing.action, "pause");

    const fatal = validationRecovery.decide({
        failure: validationRecovery.classify({
            source: "policy",
            kind: "prohibited",
            operation: "publication",
            message: "no",
        }),
        attempt: 1,
        policy: defaultPolicy,
    });
    assertEquals(fatal.action, "halt");
});

test("registers a cancellable retry with its host and always clears the wait", async () => {
    const registered: string[] = [];
    const unregistered: string[] = [];
    let active: AbortController | undefined;
    const context = {
        planName: "test-plan",
        session: {
            registerActiveInteraction(id: string, controller: AbortController) {
                registered.push(id);
                active = controller;
            },
            unregisterActiveInteraction(id: string) {
                unregistered.push(id);
            },
        },
    };
    assertEquals(await validationRecovery.waitForRetry(context, 0, "semantic"), "completed");
    assertEquals(registered, []);
    const pending = validationRecovery.waitForRetry(context, 1_000, "semantic");
    active?.abort();
    assertEquals(await pending, "canceled");
    assertEquals(unregistered, registered);
    assertEquals(await validationRecovery.waitForRetry(context, 1, "semantic"), "completed");
    assertEquals(
        registered.map((id) => id.split(":").slice(0, 3)),
        [
            ["validation-retry", "test-plan", "semantic"],
            ["validation-retry", "test-plan", "semantic"],
        ],
    );
    assertEquals(unregistered, registered);
});
