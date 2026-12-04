import { deepStrictEqual as assertEquals } from "node:assert/strict";
import { test } from "node:test";
/**
 * @module acp/interaction-mapper.test
 */

import { createAcpInteractionAdapter } from "./interaction-mapper.ts";
import type { RuntimeInteractionRequest } from "@runwield/session-runtime/interactions";

test("ACP interaction adapter does not expose the obsolete Pair form", async () => {
    const requests: string[] = [];
    const adapter = createAcpInteractionAdapter({
        acpSessionId: "acp-1",
        clientCapabilities: { elicitation: { form: {} } },
        context: {
            request: (request: string) => {
                requests.push(request);
                return Promise.resolve({ action: "accept", content: { answer: "continue" } });
            },
        },
    });
    assertEquals(adapter.supportsInteraction?.("pair_checkpoint"), false);
    assertEquals(
        await adapter.requestInteraction({
            id: "interaction-pair",
            type: "pair_checkpoint",
            prompt: "Review the increment",
        }),
        {
            outcome: "unsupported",
            message: "Pair checkpoints use ordinary ACP prompts, not structured interactions.",
        },
    );
    assertEquals(requests, []);
});

test("ACP interaction adapter maps valid selections and rejects invalid ones", async () => {
    const accepted = createAcpInteractionAdapter({
        acpSessionId: "acp-1",
        clientCapabilities: { elicitation: { form: {} } },
        context: { request: () => Promise.resolve({ action: "accept", content: { answer: "yes" } }) },
    });
    assertEquals(
        await accepted.requestInteraction({
            id: "interaction-1",
            type: "select",
            prompt: "Proceed?",
            options: [
                { value: "yes", label: "Yes" },
                { value: "no", label: "No" },
            ],
        }),
        { outcome: "selected", value: "yes", valueLabel: "Yes" },
    );

    const invalid = createAcpInteractionAdapter({
        acpSessionId: "acp-1",
        clientCapabilities: { elicitation: { form: {} } },
        context: { request: () => Promise.resolve({ action: "accept", content: { answer: "invalid" } }) },
    });
    const response = await invalid.requestInteraction({
        id: "interaction-2",
        type: "select",
        prompt: "Proceed?",
        options: [{ value: "yes", label: "Yes" }],
    });
    assertEquals(response.outcome, "unsupported");
    assertEquals(response.message, "ACP elicitation returned invalid option: invalid");
});

test("ACP interaction adapter distinguishes approval acceptance from decline", async () => {
    const makeAdapter = (answer: string) =>
        createAcpInteractionAdapter({
            acpSessionId: "acp-1",
            clientCapabilities: { elicitation: { form: {} } },
            context: { request: () => Promise.resolve({ action: "accept", content: { answer } }) },
        });
    const request: RuntimeInteractionRequest = {
        id: "interaction-1",
        type: "approval",
        prompt: "Approve?",
        options: [
            { value: "approve", label: "Approve" },
            { value: "deny", label: "Deny" },
        ],
    };
    assertEquals(await makeAdapter("approve").requestInteraction(request), {
        outcome: "accepted",
        value: true,
    });
    assertEquals(await makeAdapter("deny").requestInteraction(request), {
        outcome: "canceled",
        value: false,
        valueLabel: "Deny",
        message: "Approval was not accepted.",
    });
});

for (const type of ["select", "text", "approval"] satisfies RuntimeInteractionRequest["type"][]) {
    test(`ACP no-form ${type} is answered in chat, not a browser`, async () => {
        const adapter = createAcpInteractionAdapter({
            acpSessionId: "acp-1",
            clientCapabilities: {},
            context: {
                notify: () => {
                    throw new Error("No browser page expected");
                },
            },
            presentChatQuestion: (interaction) => Promise.resolve({ outcome: "text", value: interaction.prompt }),
        });
        assertEquals(await adapter.requestInteraction({ type, prompt: "Question" }), {
            outcome: "text",
            value: "Question",
        });
    });
}
