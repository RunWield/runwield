import { test } from "node:test";
import { strictEqual as assertStrictEquals } from "node:assert/strict";
import { assertEquals, assertLessOrEqual } from "../../test-support/assertions.ts";

import { validationRecovery } from "./validation-recovery.ts";

test("classifies typed provider failures without retrying unknown legacy text", () => {
    const rateLimit = validationRecovery.classify({
        source: "provider",
        kind: "rate_limited",
        operation: "semantic_review",
        message: "rate limited",
        retryAfter: 1,
    });
    assertEquals(rateLimit.code, "provider/rate_limited");
    assertEquals(rateLimit.recoveryClass, "transient");
    assertEquals(rateLimit.retry?.retryAfterMs, 1000);

    const legacy = validationRecovery.classify({
        source: "provider",
        kind: "legacy_text",
        operation: "semantic_review",
        message: "some untyped backend error",
    });
    assertEquals(legacy.code, "provider/legacy_unclassified");
    assertEquals(legacy.recoveryClass, "fatal");
});

test("provider failure classification rejects unbounded retry delays", () => {
    const originalNow = Date.now;
    Date.now = () => 1_800_000_000_000;
    try {
        for (const [retryAfter, expected] of [
            [5, 5000],
            [-1, undefined],
            [120, undefined],
            [new Date(1_800_000_001_000), 1000],
        ] as const) {
            const failure = validationRecovery.classify({
                source: "provider",
                kind: "rate_limited",
                operation: "semantic_review",
                message: "rate limited",
                retryAfter,
            });
            assertEquals(failure.retry?.retryAfterMs, expected);
        }
    } finally {
        Date.now = originalNow;
    }
});

test("classifies reviewer protocol, missing state, git, auth, permission, and policy failures", () => {
    assertEquals(
        validationRecovery.classify({
            source: "reviewer_protocol",
            kind: "missing_review_complete",
            operation: "semantic_review",
            message: "missing",
            required: "call review_complete",
        }).recoveryClass,
        "correctable",
    );

    assertEquals(
        validationRecovery.classify({
            source: "validation_state",
            kind: "plan_missing",
            operation: "validation_state",
            message: "plan missing",
        }).code,
        "validation_state/plan_missing",
    );

    assertEquals(
        validationRecovery.classify({
            source: "git_publication",
            kind: "target_reference_race",
            operation: "publication",
            message: "moved",
        }).recoveryClass,
        "transient",
    );

    assertEquals(
        validationRecovery.classify({
            source: "git_publication",
            kind: "remote_unavailable",
            operation: "publication",
            message: "network unavailable",
        }).recoveryClass,
        "transient",
    );

    assertEquals(
        validationRecovery.classify({
            source: "provider",
            kind: "authentication",
            operation: "semantic_review",
            message: "login expired",
        }).recoveryClass,
        "missing_information",
    );

    assertEquals(
        validationRecovery.classify({
            source: "provider",
            kind: "permission_denied",
            operation: "semantic_review",
            message: "denied",
        }).recoveryClass,
        "fatal",
    );

    assertEquals(
        validationRecovery.classify({
            source: "policy",
            kind: "prohibited",
            operation: "publication",
            message: "not allowed",
        }).code,
        "policy/prohibited",
    );
});

test("sanitizes operational text before metrics or user output", () => {
    const { message } = validationRecovery.classify({
        source: "provider",
        kind: "rate_limited",
        operation: "semantic_review",
        message: `token\n${"x".repeat(700)}`,
    });
    assertStrictEquals(message.includes("\n"), false);
    assertLessOrEqual(message.length, 500);
});
