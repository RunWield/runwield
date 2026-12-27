import { projects } from "@runwield/projects";
import { mkdir as fsMkdir, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { git } from "../../test-support/git-test-fixture.ts";
import { WorkspaceSessionContinuationService } from "./server/session-continuation.ts";
import { ownerSessionOptionsApi } from "./routes/owner-session-api.ts";

interface CommandOptionsResponse {
    commands: { name: string; description: string }[];
}

test("Workspace keeps dormant command catalogs with their original clone and its execution worktree", async () => {
    await withRuntimeCommandFixture(
        "workspace-clone-command-catalog-",
        async ({ projectRoot: first, alternateRoot: second, setModelResponseFactories }) => {
            await git(first, ["init", "-b", "main"]);
            await git(first, [
                "-c",
                "user.name=RunWield",
                "-c",
                "user.email=runwield@example.test",
                "commit",
                "--allow-empty",
                "-m",
                "Start project",
            ]);
            await git(first, ["clone", first, second]);
            const origin = "https://example.invalid/command-catalog.git";
            await git(first, ["remote", "add", "origin", origin]);
            await git(second, ["remote", "set-url", "origin", origin]);
            const store = openOwnerCoordinationStore();
            const service = new WorkspaceSessionContinuationService({ store });
            const execution = join(second, "..", "second-execution");
            try {
                const firstProject = store.projects.register({ root: first });
                const secondProject = store.projects.register({ root: second });
                assertEquals((await projects.open(first)).id, firstProject.projectId);
                assertEquals((await projects.open(second)).id, secondProject.projectId);
                assertEquals(firstProject.projectId, secondProject.projectId);
                await git(second, ["worktree", "add", "-b", "second-execution", execution]);
                for (const [cwd, text] of [
                    [first, "First clone"],
                    [second, "Second clone"],
                    [execution, "Second execution"],
                ]) {
                    const prompts = join(cwd, ".wld", "prompts");
                    await fsMkdir(prompts, { recursive: true });
                    await fsWriteFile(join(prompts, "deploy.md"), `---\ndescription: ${text}\n---\n${text} body.\n`);
                }
                setModelResponseFactories(
                    Array.from({ length: 4 }, () => () => fauxAssistantMessage(fauxText("Session persisted."))),
                );
                const save = async (cwd: string, executionCwd?: string) => {
                    const { sessionId } = await service.runtime.createSession({ cwd, agentName: "engineer" });
                    const turn = await service.runtime.promptUserTurn(sessionId, {
                        initialRequest: "Prepare command catalog.",
                    });
                    assertEquals(turn.ok, true);
                    const managed = service.runtime.getSessionSnapshot(sessionId)?.managed;
                    assert(managed?.runwieldSessionId);
                    if (executionCwd) {
                        const changed = await service.runtime.setActiveExecutionWorkflow(sessionId, {
                            planName: "recorded-checkout",
                            executionCwd,
                            executionAgent: "engineer",
                            triageMeta: { classification: "QUICK_FIX" },
                        });
                        assertEquals(changed.ok, true);
                    }
                    return managed.runwieldSessionId;
                };
                const firstSession = await save(first);
                const secondSession = await save(second);
                const executionSession = await save(second, execution);
                const outside = join(second, "..", "other-project");
                await fsMkdir(outside);
                await projects.open(outside);
                const foreignSession = await save(second, outside);
                await service.runtime.closeAllSessions();
                const options = (projectId: string, session: string) =>
                    ownerSessionOptionsApi({
                        url: new URL(`http://owner.test/session-options?session=${session}`),
                        params: { projectId },
                        state: { store, sessionContinuation: service },
                    });
                for (const [projectId, id, expected] of [
                    [firstProject.projectId, firstSession, "First clone"],
                    [secondProject.projectId, secondSession, "Second clone"],
                    [secondProject.projectId, executionSession, "Second execution"],
                ]) {
                    const response = await options(projectId, id);
                    const body = (await response.json()) as CommandOptionsResponse;
                    assertEquals(response.status, 200, JSON.stringify(body));
                    assertEquals(body.commands.find(({ name }) => name === "deploy")?.description, expected);
                }
                const foreign = await options(secondProject.projectId, foreignSession);
                assertEquals(foreign.status, 400);
                assertStringIncludes(await foreign.text(), "checkout no longer belongs to this Project");
            } finally {
                await service.runtime.closeAllSessions();
                service.close();
                store.close();
            }
        },
    );
});
