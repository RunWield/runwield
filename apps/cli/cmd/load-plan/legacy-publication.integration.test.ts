import { runtimeSourceArgs } from "../../../../src/testing/runtime-source-args.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getCwd } from "../../../../src/constants.ts";
import { test } from "node:test";
import {
    realpath as fsRealpath,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    rm as fsRm,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import process from "node:process";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertStringIncludes } from "../../../../src/testing/assertions.ts";
import { fileURLToPath as fromFileUrl } from "node:url";
import { join } from "node:path";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { defineCommittedGitFixture, git } from "../../../../src/shared/git-test-fixture.ts";
import { resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { createInteractiveSessionRuntime as createSessionRuntime } from "@runwield/session-runtime/services";
import {
    advancePublicationAttempt,
    createPublicationAttempt,
    recordPublicationFailure,
} from "@runwield/workflow/publication";
import { findById } from "@runwield/project-runtime/test-fixtures";
import type { EditorAPI, UiAPI } from "../../../tui/api.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { runLoadPlanCommand } from "./index.ts";

const planPath = "docs/plans/demo.md";
const seed = defineCommittedGitFixture({
    ".gitignore": ".wld/\n",
    "README.md": "Project\n",
    [planPath]:
        "---\nplanId: plan-demo\nclassification: PLANNED_CHANGE\nstatus: ready_for_work\ntargetBranch: main\n---\n# Demo\n",
});
const driver = fromFileUrl(
    new URL("../../../../test-support/integration/workflow/testing/publication-process-driver.ts", import.meta.url),
);

for (const repair of [false, true]) {
    test(`load-plan adopts legacy ${repair ? "repair" : "publication"} while preserving saved work`, async () => {
        await withRuntimeCommandFixture("legacy-publication-", async () => {
            const sandboxHome = process.env["WLD_TEST_SANDBOX_HOME"];
            delete process.env["WLD_TEST_SANDBOX_HOME"];
            const root = await fsRealpath(await seed.checkout());
            const directory = await fsRealpath(await fsMkdtemp(join(tmpdir(), "legacy-publication-git-")));
            const tree = join(directory, "execution");
            const remote = join(directory, "remote.git");
            const runtime = createSessionRuntime();
            try {
                const targetHead = await git(root, ["rev-parse", "HEAD"]);
                await fsMkdir(remote);
                await git(remote, ["init", "--bare"]);
                await git(root, ["remote", "add", "origin", remote]);
                await git(root, ["push", "-u", "origin", "main"]);
                await git(root, ["worktree", "add", "-b", "worktree/demo", tree]);
                await fsWriteFile(join(tree, "implementation.txt"), "Implemented before upgrade\n");
                await git(tree, ["add", "implementation.txt"]);
                await git(tree, ["commit", "-m", "Implement demo"]);
                const validatedCommit = await git(tree, ["rev-parse", "HEAD"]);
                await fsWriteFile(
                    join(tree, planPath),
                    `---\nplanId: plan-demo\nclassification: PLANNED_CHANGE\nstatus: validated\ntargetBranch: main\nvalidatedCommit: ${validatedCommit}\n---\n# Demo\n`,
                );
                await git(tree, ["add", planPath]);
                await git(tree, ["commit", "-m", "Record validation"]);
                const artifactCommit = await git(tree, ["rev-parse", "HEAD"]);
                const legacyBase = getRunWieldRuntimeDir(root);
                const publicationRoot = join(legacyBase, "plan-staging", "attempt-1");
                let publication = advancePublicationAttempt(
                    createPublicationAttempt({
                        attemptId: "attempt-1",
                        planId: "plan-demo",
                        planName: "demo",
                        targetBranch: "main",
                        executionBranch: "worktree/demo",
                        executionCwd: tree,
                        publicationRoot,
                        validatedCommit,
                        targetHeadAtSeal: targetHead,
                    }),
                    "artifacts_committed",
                    { artifactCommit, planPaths: [planPath] },
                );
                if (repair) {
                    await git(root, ["clone", "--branch", "main", root, publicationRoot]);
                    await fsWriteFile(join(publicationRoot, "README.md"), "Uncommitted repair\n");
                    publication = recordPublicationFailure(publication, {
                        kind: "needs_repair",
                        message: "Interrupted repair",
                        repairRoot: publicationRoot,
                    });
                }
                await fsMkdir(legacyBase, { recursive: true });
                const entry = {
                    id: "attempt-1",
                    planId: "plan-demo",
                    planName: "demo",
                    baseBranch: "main",
                    baseRef: "refs/heads/main",
                    baseCommit: targetHead,
                    branch: "worktree/demo",
                    path: tree,
                    status: "validated",
                    createdAt: publication.createdAt,
                    updatedAt: publication.updatedAt,
                    publication,
                };
                await fsWriteFile(join(legacyBase, "worktrees.json"), JSON.stringify({ version: 2, entries: [entry] }));
                await fsWriteFile(join(root, "README.md"), "Unsaved primary changes\n");
                const statusArgs = ["status", "--porcelain", "--", ".", ":(exclude).gitignore"];
                const primaryStatus = await git(root, statusArgs);
                const messages: string[] = [];
                let menus = 0;
                const uiAPI: UiAPI = {
                    abortActivePrompt: () => {},
                    appendSystemMessage: (message) => messages.push(message),
                    appendAgentMessageStart: () => ({ appendText: () => {} }),
                    requestRender: () => {},
                    promptSelect: (_prompt, choices) => {
                        menus++;
                        assert(choices.some((choice) => choice.value === "cancel"));
                        return Promise.resolve("cancel");
                    },
                    promptText: () => Promise.resolve(null),
                    showModelSelector: () => {},
                };
                const editor: EditorAPI = {
                    disableSubmit: true,
                    setText: () => {},
                    setAutocompleteProvider: () => {},
                    handleInput: () => {},
                };
                const { sessionId } = await runtime.createSession({ cwd: root, agentName: "router" });
                // These are production entry points, not direct migration calls.
                for (let load = 0; load < 2; load++) {
                    await runLoadPlanCommand([join(root, planPath)], {
                        sessionRuntime: runtime,
                        sessionId,
                        uiAPI,
                        editor,
                    });
                }
                assertEquals(menus, 2);
                assertStringIncludes(messages.join("\n"), "Plan loaded: demo");
                const relocatedRoot = join(
                    resolveProjectRuntimeLayout(root).primary.publicationStagingRoot,
                    "attempt-1",
                );
                assertEquals((await findById(root, "attempt-1"))?.publication, {
                    ...publication,
                    publicationRoot: relocatedRoot,
                    ...(publication.failure ? { failure: { ...publication.failure, repairRoot: relocatedRoot } } : {}),
                });
                await fsStat(resolveProjectRuntimeLayout(root).primary.worktreeRegistryPath);
                assertEquals(
                    await fsStat(join(legacyBase, "worktrees.json"))
                        .then(() => true)
                        .catch(() => false),
                    false,
                );
                assertEquals(await git(root, ["rev-parse", "HEAD"]), targetHead);
                assertEquals(await git(root, statusArgs), primaryStatus);
                assertStringIncludes(await fsReadFile(join(root, ".gitignore"), "utf8"), ".wld/internal/");
                assertEquals(await fsReadFile(join(root, "README.md"), "utf8"), "Unsaved primary changes\n");
                if (repair) {
                    assertEquals(
                        await git(root, ["check-ignore", ".wld/plan-staging/attempt-1"]),
                        ".wld/plan-staging/attempt-1",
                    );
                    assertEquals(await fsReadFile(join(relocatedRoot, "README.md"), "utf8"), "Uncommitted repair\n");
                    assertEquals(await git(relocatedRoot, ["rev-parse", "HEAD"]), targetHead);
                } else {
                    const configPath = join(directory, "resume.json");
                    await fsWriteFile(
                        configPath,
                        JSON.stringify({
                            projectRoot: root,
                            attemptId: "attempt-1",
                            planName: "demo",
                            targetBranch: "main",
                            executionBranch: "worktree/demo",
                            executionCwd: tree,
                        }),
                    );
                    const resumed = await captureForegroundProcess(process.execPath, {
                        args: runtimeSourceArgs(["run", "-A", driver, configPath]),
                        cwd: getCwd(),
                    });
                    assertEquals(resumed.code, 0, new TextDecoder().decode(resumed.stderr));
                    await git(remote, ["merge-base", "--is-ancestor", artifactCommit, "main"]);
                    assertEquals(await findById(root, "attempt-1"), null);
                    assertEquals(await git(root, ["branch", "--list", "worktree/demo"]), "");
                    assertEquals(await git(root, ["rev-parse", "HEAD"]), targetHead);
                    assertEquals(await git(root, statusArgs), primaryStatus);
                }
            } finally {
                if (sandboxHome === undefined) delete process.env["WLD_TEST_SANDBOX_HOME"];
                else process.env["WLD_TEST_SANDBOX_HOME"] = sandboxHome;
                runtime.closeAllSessions();
                await git(root, ["worktree", "remove", "--force", tree]).catch(() => {});
                await fsRm(root, { recursive: true });
                await fsRm(directory, { recursive: true });
            }
        });
    });
}
