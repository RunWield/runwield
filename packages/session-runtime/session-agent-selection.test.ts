import { assertEquals } from "../../src/testing/assertions.ts";
import { throws } from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { agentRegistry } from "@runwield/agents";
import type { JsonRecord } from "@runwield/parsing/jsonc";
import { getCwd } from "../../src/constants.ts";
import {
    readPersistedActiveAgentName,
    readPersistedManualModelState,
    recordRootAgentSelection,
    recordManualModelSelection,
} from "@runwield/session-runtime/transcript";
import { readPersistedModelState, resolveResumeAgentName } from "./session-agent-selection.ts";

const { primary: primaryAgentIds } = agentRegistry.ids;

interface FixtureEntryData {
    agentName?: string;
    displayName?: string;
    provider?: string;
    model?: string;
}

interface FixtureSessionEntry {
    type: string;
    customType?: string;
    provider?: string;
    modelId?: string;
    data?: FixtureEntryData;
}

function makeSessionManager(entries: FixtureSessionEntry[] = []) {
    const session = SessionManager.inMemory(getCwd());
    for (const entry of entries) {
        if (entry.type === "model_change") session.appendModelChange(entry.provider ?? "", entry.modelId ?? "");
        else session.appendCustomEntry(entry.customType ?? "", entry.data);
    }
    return session;
}

test("recordRootAgentSelection stores and reads the latest active root agent", () => {
    const sessionManager = makeSessionManager();

    recordRootAgentSelection(sessionManager, primaryAgentIds.ROUTER, "Router");
    recordRootAgentSelection(sessionManager, primaryAgentIds.PLANNER, "Planner");

    assertEquals(readPersistedActiveAgentName(sessionManager), primaryAgentIds.PLANNER);
});

test("recordRootAgentSelection persists display name with canonical root agent", () => {
    const sessionManager = makeSessionManager();

    recordRootAgentSelection(sessionManager, "project-operator", "Project Operator");

    assertEquals(
        sessionManager
            .getBranch()
            .filter((entry) => entry.type === "custom")
            .map(({ type, customType, data }) => ({ type, customType, data })),
        [
            {
                type: "custom",
                customType: "runwield.active_agent",
                data: { agentName: "project-operator", displayName: "Project Operator" },
            },
        ],
    );
    assertEquals(readPersistedActiveAgentName(sessionManager), "project-operator");
});

test("recordRootAgentSelection skips duplicate adjacent markers", () => {
    const sessionManager = makeSessionManager();

    recordRootAgentSelection(sessionManager, primaryAgentIds.PLANNER);
    recordRootAgentSelection(sessionManager, primaryAgentIds.PLANNER);

    const markers = sessionManager.getBranch().filter((entry) => entry.type === "custom");
    assertEquals(markers.length, 1);
    assertEquals(markers[0].customType, "runwield.active_agent");
});

test("root Agent selection records provider or model changes without repeating the same Agent marker", () => {
    const sessionManager = makeSessionManager();
    const firstModel = { provider: "test-provider", model: "first" };
    const nextModel = { provider: "test-provider", model: "next" };
    const nextProvider = { provider: "other-provider", model: nextModel.model };
    sessionManager.appendModelChange(firstModel.provider, firstModel.model);

    recordRootAgentSelection(sessionManager, "router", "Router", firstModel);
    recordRootAgentSelection(sessionManager, "router", "Router", nextModel);
    recordRootAgentSelection(sessionManager, "router", "Router", nextModel);
    assertEquals(readPersistedModelState(sessionManager), nextModel);

    recordRootAgentSelection(sessionManager, "router", "Router", nextProvider);
    recordRootAgentSelection(sessionManager, "router", "Router", nextProvider);

    assertEquals(
        sessionManager.getBranch().map((entry) => entry.type),
        ["model_change", "custom", "model_change", "model_change"],
    );
    assertEquals(readPersistedModelState(sessionManager), nextProvider);
    assertEquals(readPersistedActiveAgentName(sessionManager), "router");
});

test("selection reads the selected Pi branch even when another branch has newer markers", async () => {
    const sessionManager = makeSessionManager();
    const routerModel = { provider: "test-provider", model: "router-model" };
    recordRootAgentSelection(sessionManager, "router", "Router", routerModel);
    recordManualModelSelection(sessionManager, routerModel.provider, "manual-router");
    const selectedLeaf = sessionManager.getLeafEntry()!;

    recordRootAgentSelection(sessionManager, "planner", "Planner", {
        provider: "test-provider",
        model: "planner-model",
    });
    recordManualModelSelection(sessionManager, "test-provider", "manual-planner");
    sessionManager.branch(selectedLeaf.id);
    sessionManager.appendCustomEntry("runwield.active_agent", { agentName: false });
    sessionManager.appendCustomEntry("runwield.manual_model", { model: 123 });

    assertEquals(await resolveResumeAgentName(sessionManager), "router");
    assertEquals(readPersistedActiveAgentName(sessionManager), "router");
    assertEquals(readPersistedModelState(sessionManager), routerModel);
    assertEquals(readPersistedManualModelState(sessionManager, "router")?.model, "manual-router");

    sessionManager.resetLeaf();
    assertEquals(readPersistedActiveAgentName(sessionManager), null);
    assertEquals(readPersistedManualModelState(sessionManager), null);
    assertEquals(readPersistedModelState(sessionManager), null);
    assertEquals(await resolveResumeAgentName(sessionManager), "router");

    const fullTranscript = { getEntries: () => sessionManager.getEntries() };
    assertEquals(readPersistedActiveAgentName(fullTranscript), "planner");
    assertEquals(readPersistedManualModelState(fullTranscript, "planner")?.model, "manual-planner");
});

test("readPersistedModelState returns the latest persisted model", () => {
    const sessionManager = makeSessionManager([
        { type: "model_change", provider: "first-provider", modelId: "first-model" },
        { type: "model_change", provider: "last-provider", modelId: "last-model" },
    ]);

    assertEquals(readPersistedModelState(sessionManager), {
        provider: "last-provider",
        model: "last-model",
    });
});

test("readPersistedModelState ignores malformed model entries", () => {
    const sessionManager = makeSessionManager([
        { type: "model_change", provider: "valid-provider", modelId: "valid-model" },
        { type: "model_change", provider: "broken-provider", modelId: "" },
    ]);

    assertEquals(readPersistedModelState(sessionManager), {
        provider: "valid-provider",
        model: "valid-model",
    });
});

test("reading historical Pi model changes preserves missing fields and rejects corrupt field types", async () => {
    const directory = await mkdtemp(join(tmpdir(), "wld-selection-"));
    const path = join(directory, "historical.jsonl");
    const timestamp = "2026-08-01T00:00:00.000Z";
    async function openWithLatestModelChange(fields: JsonRecord) {
        const records = [
            { type: "session", version: CURRENT_SESSION_VERSION, cwd: getCwd(), id: "historical", timestamp },
            { type: "model_change", id: "initial", parentId: null, timestamp, provider: "test", modelId: "initial" },
            { type: "model_change", id: "latest", parentId: "initial", timestamp, ...fields },
        ];
        await writeFile(path, records.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
        return SessionManager.open(path);
    }

    try {
        const missingModels: JsonRecord[] = [
            { provider: 7 },
            { provider: 7, modelId: null },
            { provider: 7, modelId: " " },
        ];
        for (const fields of missingModels) {
            const session = await openWithLatestModelChange(fields);
            assertEquals(readPersistedModelState(session), { provider: "test", model: "initial" });
        }
        const missingProviders: JsonRecord[] = [{ modelId: " latest " }, { modelId: " latest ", provider: null }];
        for (const fields of missingProviders) {
            const session = await openWithLatestModelChange(fields);
            assertEquals(readPersistedModelState(session), { provider: "", model: "latest" });
        }
        const invalidModel = await openWithLatestModelChange({ provider: "test", modelId: 7 });
        throws(() => readPersistedModelState(invalidModel), { name: "TypeError", message: /modelId/ });

        const invalidProvider = await openWithLatestModelChange({ provider: 7, modelId: "latest" });
        throws(() => readPersistedModelState(invalidProvider), { name: "TypeError", message: /provider/ });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("manual model selection persists and reads the latest explicit choice", () => {
    const sessionManager = makeSessionManager();

    recordManualModelSelection(sessionManager, "openai-codex", "gpt-5.5");
    recordManualModelSelection(sessionManager, "openai-codex", "gpt-5.6-luna");

    assertEquals(readPersistedManualModelState(sessionManager), {
        provider: "openai-codex",
        model: "gpt-5.6-luna",
    });
});

test("readPersistedManualModelState ignores malformed markers", () => {
    const sessionManager = makeSessionManager([
        { type: "custom", customType: "runwield.manual_model", data: { provider: "openai-codex", model: "gpt-5.5" } },
        { type: "custom", customType: "runwield.manual_model", data: { provider: "openai-codex", model: "" } },
    ]);

    assertEquals(readPersistedManualModelState(sessionManager), {
        provider: "openai-codex",
        model: "gpt-5.5",
    });
});

test("manual model belongs to the active Agent and does not return after switching away and back", () => {
    const sessionManager = SessionManager.inMemory(getCwd());
    recordRootAgentSelection(sessionManager, "router");
    recordManualModelSelection(sessionManager, "test-provider", "manual");
    assertEquals(readPersistedManualModelState(sessionManager, "router"), {
        provider: "test-provider",
        model: "manual",
    });
    assertEquals(readPersistedManualModelState(sessionManager, "planner"), null);
    recordRootAgentSelection(sessionManager, "Router");
    assertEquals(readPersistedManualModelState(sessionManager)?.model, "manual");
    recordRootAgentSelection(sessionManager, "planner");
    assertEquals(readPersistedManualModelState(sessionManager), null);
    recordRootAgentSelection(sessionManager, "router");
    assertEquals(readPersistedManualModelState(sessionManager), null);
    recordManualModelSelection(sessionManager, "test-provider", "new-choice");
    assertEquals(readPersistedManualModelState(sessionManager)?.model, "new-choice");
});

test("manual model selected before the first Agent marker survives initial activation only", () => {
    const sessionManager = SessionManager.inMemory(getCwd());
    recordManualModelSelection(sessionManager, "test-provider", "manual");
    recordRootAgentSelection(sessionManager, "router");
    assertEquals(readPersistedManualModelState(sessionManager)?.model, "manual");
    recordRootAgentSelection(sessionManager, "guide");
    assertEquals(readPersistedManualModelState(sessionManager), null);
});

test("resolveResumeAgentName returns persisted valid agent", async () => {
    const sessionManager = makeSessionManager([
        { type: "custom", customType: "runwield.active_agent", data: { agentName: primaryAgentIds.PLANNER } },
    ]);

    assertEquals(await resolveResumeAgentName(sessionManager), primaryAgentIds.PLANNER);
});

test("resolveResumeAgentName preserves the persistent workflow-only Slicer", async () => {
    const sessionManager = makeSessionManager([
        { type: "custom", customType: "runwield.active_agent", data: { agentName: primaryAgentIds.ARCHITECT } },
        { type: "custom", customType: "runwield.active_agent", data: { agentName: primaryAgentIds.SLICER } },
    ]);

    assertEquals(await resolveResumeAgentName(sessionManager), primaryAgentIds.SLICER);
});

test("resolveResumeAgentName returns canonical filename identity instead of display casing", async () => {
    const sessionManager = makeSessionManager([
        { type: "custom", customType: "runwield.active_agent", data: { agentName: "pLaNnEr" } },
    ]);

    assertEquals(await resolveResumeAgentName(sessionManager), primaryAgentIds.PLANNER);
});

test("resolveResumeAgentName skips stale invalid markers and uses the latest valid agent", async () => {
    const sessionManager = makeSessionManager([
        { type: "custom", customType: "runwield.active_agent", data: { agentName: primaryAgentIds.PLANNER } },
        { type: "custom", customType: "runwield.active_agent", data: { agentName: "not-real" } },
    ]);

    assertEquals(await resolveResumeAgentName(sessionManager), primaryAgentIds.PLANNER);
});

test("resume Agent lookup skips an invalid identity while manual model hydration still rejects it", async () => {
    const sessionManager = makeSessionManager();
    recordRootAgentSelection(sessionManager, "planner", "Planner");
    recordManualModelSelection(sessionManager, "test-provider", "planner-override");
    assertEquals(readPersistedManualModelState(sessionManager, "planner"), {
        provider: "test-provider",
        model: "planner-override",
    });

    sessionManager.appendCustomEntry("runwield.active_agent", { agentName: "Broken Identity" });
    assertEquals(await resolveResumeAgentName(sessionManager), "planner");
    throws(
        () => readPersistedManualModelState(sessionManager, "planner"),
        /Invalid agent internal name: "Broken Identity"/,
    );
});

test("resolveResumeAgentName falls back to router for missing or invalid markers", async () => {
    assertEquals(await resolveResumeAgentName(makeSessionManager()), primaryAgentIds.ROUTER);
    assertEquals(
        await resolveResumeAgentName(
            makeSessionManager([
                { type: "custom", customType: "runwield.active_agent", data: { agentName: "not-real" } },
            ]),
        ),
        primaryAgentIds.ROUTER,
    );
});
