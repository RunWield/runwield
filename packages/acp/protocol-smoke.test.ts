import { test } from "node:test";
/**
 * @module acp/protocol-smoke.test
 */

import {
    deepStrictEqual as assertEquals,
    match as assertMatch,
    ok as assert,
    throws as assertThrows,
} from "node:assert/strict";
import { RequestError } from "@agentclientprotocol/sdk/unstable";
import { decodeAcpSteeringRequest, findAcpSchemaViolations } from "@runwield/acp/protocol";

test("ACP Cost requires an amount and a currency", () => {
    assertEquals(findAcpSchemaViolations("Cost", { amount: 0.5, currency: "USD" }), []);

    for (const invalid of [JSON.parse('{"amount":0.5}'), JSON.parse('{"currency":"USD"}'), 0.5]) {
        assert(
            findAcpSchemaViolations("Cost", invalid).length > 0,
            `ACP Cost should reject ${JSON.stringify(invalid)}`,
        );
    }
});

test("ACP schema validation rejects names outside the published definitions", () => {
    assertThrows(() => findAcpSchemaViolations("constructor", {}), {
        name: "Error",
        message: /Unknown ACP schema definition/,
    });
});

test("ACP usage_update carries cost as an object, never a bare number", () => {
    const usageUpdate = { sessionUpdate: "usage_update", used: 12, size: 200 };

    assertEquals(findAcpSchemaViolations("UsageUpdate", usageUpdate), []);
    assertEquals(
        findAcpSchemaViolations("UsageUpdate", { ...usageUpdate, cost: { amount: 1.5, currency: "USD" } }),
        [],
    );
    assert(findAcpSchemaViolations("UsageUpdate", { ...usageUpdate, cost: 1.5 }).length > 0);
});

test("the public ACP steering decoder preserves request metadata", () => {
    const prompt = [{ type: "text", text: "Keep the logs" }];
    const request = {
        sessionId: "session-1",
        prompt,
        _meta: { steering: { idleBehavior: "promptRequired" }, clientHint: "test" },
    };
    assertEquals(decodeAcpSteeringRequest(request), request);
    assertThrows(
        () => decodeAcpSteeringRequest({ ...request, _meta: { steering: { idleBehavior: "enqueue" } } }),
        (error) => {
            assert(error instanceof RequestError);
            assertMatch(error.message, /_session\/steering idleBehavior must be promptRequired/);
            assertEquals(error.code, -32602);
            return true;
        },
    );
});
