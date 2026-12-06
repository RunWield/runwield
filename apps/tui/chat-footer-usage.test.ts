import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../src/testing/assertions.ts";
import { withSessionViewFixture } from "./testing/session-view-fixture.ts";
import { emitHostedSessionRuntimeEvent } from "@runwield/session-runtime/host";
import { type RuntimeUsage } from "@runwield/session-runtime/events";
import { createChatFooterController } from "./chat-footer.ts";
import { initRunWieldTheme } from "../../src/ui/theme/theme.ts";

initRunWieldTheme();

const absent: RuntimeUsage = {
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
};

test("footer shows unavailable categories before a measurement", async () => {
    await withSessionViewFixture(({ runtime, sessionId }) => {
        const controller = createChatFooterController({
            runtime,
            getSessionId: () => sessionId,
            requestRender: () => {},
        });
        try {
            const text = controller.component.render(200).join("\n");
            for (const label of ["↑—", "↓—", "R—", "W—", "$—"]) assertStringIncludes(text, label);
        } finally {
            controller.dispose();
        }
    });
});

test("footer preserves present values and measured zero beside unavailable categories", async () => {
    await withSessionViewFixture(({ runtime, sessionId, session }) => {
        const controller = createChatFooterController({
            runtime,
            getSessionId: () => sessionId,
            requestRender: () => {},
        });
        try {
            emitHostedSessionRuntimeEvent(session, {
                type: "usage",
                usage: { ...absent, inputTokens: 12, outputTokens: 0 },
            });
            emitHostedSessionRuntimeEvent(session, { type: "usage", usage: absent });
            const text = controller.component.render(200).join("\n");
            for (const label of ["↑12", "↓0", "R—", "W—", "$—"]) assertStringIncludes(text, label);
            assertEquals(text.includes("$0.000"), false);
        } finally {
            controller.dispose();
        }
    });
});

test("footer shows reported zero cost and sums only measured values", async () => {
    await withSessionViewFixture(({ runtime, sessionId, session }) => {
        const controller = createChatFooterController({
            runtime,
            getSessionId: () => sessionId,
            requestRender: () => {},
        });
        try {
            emitHostedSessionRuntimeEvent(session, {
                type: "usage",
                usage: { ...absent, inputTokens: 12, costUsd: 0 },
            });
            emitHostedSessionRuntimeEvent(session, { type: "usage", usage: { ...absent, inputTokens: 8 } });
            const text = controller.component.render(200).join("\n");
            assertStringIncludes(text, "↑20");
            assertStringIncludes(text, "$0.000");
        } finally {
            controller.dispose();
        }
    });
});
