import { throws as assertThrows } from "node:assert/strict";
import { test } from "node:test";
import { assertAcpFrameSchema } from "./acp-schema.ts";

test("assertAcpFrameSchema validates serialized NDJSON frames and handles malformed frames", () => {
    const validFrame = JSON.stringify({ result: { amount: 10, currency: "USD" } });
    assertAcpFrameSchema("Cost", validFrame, (message) => message.result);

    const invalidCostFrame = JSON.stringify({ result: { amount: 10 } });
    assertThrows(() => assertAcpFrameSchema("Cost", invalidCostFrame, (message) => message.result), {
        name: "Error",
        message: /ACP Cost schema violations:\s+Cost: missing required property "currency"/,
    });

    assertThrows(() => assertAcpFrameSchema("Cost", "{ not valid json", (message) => message.result), {
        name: "Error",
        message: /is not valid JSON/,
    });

    assertThrows(() => assertAcpFrameSchema("Cost", "null", (message) => message.result), {
        name: "Error",
        message: /must be a JSON object/,
    });

    assertThrows(() => assertAcpFrameSchema("Cost", "123", (message) => message.result), {
        name: "Error",
        message: /must be a JSON object/,
    });
});
