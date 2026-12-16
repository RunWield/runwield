import { openPlanStore } from "@runwield/plan-store";
import { test } from "node:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertStringIncludes } from "../../assertions.ts";
import { withRuntimeCommandFixture } from "../../../apps/cli/cmd/testing/runtime-command-fixture.ts";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import { openFileSessionStore } from "@runwield/session-runtime/persistence/file-store";
import { readSessionArtifact } from "@runwield/session-runtime/read-session-artifact";
import { projects } from "@runwield/projects";

for (const outcome of ["registered", "feedback", "rejected"] as const) {
    test(`artifact_written ${outcome} uses the real managed turn and durable artifact store`, async () => {
        await withRuntimeCommandFixture(
            `artifact-written-${outcome}-`,
            async ({ projectRoot, setModelResponseFactories }) => {
                const path = outcome === "rejected" ? "sidebar.md" : "docs/prd/sidebar.md";
                const markdown = "# Session Sidebar\n\nDetails owned by the project.\n";
                await mkdir(join(projectRoot, "docs/prd"), { recursive: true });
                await writeFile(join(projectRoot, path), markdown);
                const runtime = createSessionRuntime();
                const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "ideator" });
                const interactions: string[] = [];
                let output = "";
                let observedOutcome = "";
                let modelContinuation = "";
                runtime.subscribeSessionEvents(sessionId, (event) => {
                    if (event.type === "tool_end" && event.toolName === "artifact_written") {
                        output = event.output;
                        const details = event.details;
                        observedOutcome = details && "outcome" in details ? String(details.outcome) : "";
                    }
                });
                runtime.setInteractionAdapter(sessionId, {
                    supportsInteraction: () => true,
                    requestInteraction: (request) => {
                        interactions.push(request.type);
                        if (request.type === "select")
                            return { outcome: "selected", value: outcome === "feedback" ? "review_now" : "keep" };
                        assertEquals(request._meta?.artifactPath, "docs/prd/sidebar.md");
                        assertEquals(request._meta?.markdown, markdown);
                        return { outcome: "text", value: "Clarify the empty state." };
                    },
                });
                setModelResponseFactories([
                    () => fauxAssistantMessage(fauxToolCall("artifact_written", { path, kind: "prd" })),
                    (context) => {
                        modelContinuation = JSON.stringify(context.messages);
                        return fauxAssistantMessage(fauxText("Artifact result received."));
                    },
                ]);
                let durableId = "";
                try {
                    assertEquals(
                        (await runtime.promptUserTurn(sessionId, { initialRequest: "Register the completed PRD." })).ok,
                        true,
                    );
                    assertEquals(observedOutcome, outcome);
                    durableId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId || "";
                    if (outcome === "feedback") {
                        assertEquals(interactions, ["select", "artifact_review"]);
                        assertStringIncludes(output, "Revise the artifact");
                        assertStringIncludes(modelContinuation, "Clarify the empty state.");
                    } else if (outcome === "rejected") {
                        assertEquals(interactions, []);
                        assertStringIncludes(output, "docs/prd/");
                    } else {
                        assertEquals(interactions, ["select"]);
                        assertStringIncludes(output, "docs/prd/sidebar.md");
                    }
                    assertEquals(await readFile(join(projectRoot, path), "utf8"), markdown);
                } finally {
                    await runtime.closeAllSessionsWhenIdle();
                }
                const reopened = openFileSessionStore();
                try {
                    const artifacts = reopened.listSessionArtifacts(durableId);
                    assertEquals(
                        artifacts.map((artifact) => ({
                            kind: artifact.kind,
                            path: artifact.path,
                            title: artifact.title,
                        })),
                        outcome === "rejected"
                            ? []
                            : [{ kind: "prd", path: "docs/prd/sidebar.md", title: "Session Sidebar" }],
                    );
                } finally {
                    reopened.close();
                }
            },
        );
    });
}

test("artifact_written saves Plan and Epic references that survive rename, name reuse, and archive", async () => {
    await withRuntimeCommandFixture("artifact-written-owned-", async ({ projectRoot, setModelResponseFactories }) => {
        const { plans } = openPlanStore(await projects.open(projectRoot));
        const original = await plans.write({ name: "release", body: "# Original Plan\n", type: "epic" });
        const writer = await plans.lock(original.id, "QA setup");
        await plans.saveManualQa(writer, "# Original QA\n");
        await plans.unlock(writer);
        const runtime = createSessionRuntime();
        const { sessionId } = await runtime.createSession({ cwd: projectRoot, agentName: "ideator" });
        const paths: string[] = [];
        runtime.subscribeSessionEvents(sessionId, (event) => {
            if (event.type === "tool_end" && event.toolName === "artifact_written") paths.push(event.output);
        });
        setModelResponseFactories([
            () => fauxAssistantMessage(fauxToolCall("artifact_written", { path: "plans/release", kind: "plan" })),
            () =>
                fauxAssistantMessage(
                    fauxToolCall("artifact_written", {
                        path: `qa/${original.id}`,
                        kind: "epic-artifact",
                    }),
                ),
            () => fauxAssistantMessage(fauxText("Artifacts registered.")),
        ]);
        let durableId = "";
        try {
            assertEquals(
                (await runtime.promptUserTurn(sessionId, { initialRequest: "Register both artifacts." })).ok,
                true,
            );
            durableId = runtime.getSessionSnapshot(sessionId)?.managed?.runwieldSessionId || "";
            assertStringIncludes(paths[0], "Registered plan artifact: plans/release.md");
            assertStringIncludes(paths[1], "Registered epic-artifact artifact: qa/release.md");
        } finally {
            await runtime.closeAllSessionsWhenIdle();
        }

        await plans.rename(original.id, "original-release");
        await plans.write({ name: "release", body: "# Replacement Plan", type: "epic" });
        const reopened = openFileSessionStore();
        try {
            const [plan, epic] = reopened.listSessionArtifacts(durableId);
            assertEquals(plan.path, `plans/${original.id}`);
            assertEquals(epic.path, `qa/${original.id}`);
            for (const read of [false, true]) {
                if (read) await plans.archive(original.id);
                assertEquals((await readSessionArtifact(projectRoot, plan)).markdown, "# Original Plan\n");
                assertEquals((await readSessionArtifact(projectRoot, epic)).markdown, "# Original QA\n");
            }
        } finally {
            reopened.close();
        }
    });
});
