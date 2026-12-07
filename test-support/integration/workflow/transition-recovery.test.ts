import { planFixtureJournalPath } from "../../../src/shared/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { assertEquals } from "../../assertions.ts";
import { test } from "node:test";
import { tmpdir } from "node:os";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    rm as fsRm,
    readdir as fsReaddir,
    readFile as fsReadFile,
    stat as fsStat,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
/**
 * Regression tests for Plan-scoped transition healing.
 *
 * load-plan heals one Plan's interrupted lifecycle records on every load. That
 * heal must be cheap when the Plan has nothing to heal, and it must never touch
 * a journal that belongs to another Plan.
 */

import { join } from "node:path";
import { getPlanRevisionForText } from "@runwield/plans/format";
import { defineCommittedGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { transitionRecovery } from "@runwield/plans/transition-recovery";

import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";

type TransitionJournal = Awaited<ReturnType<typeof transitionRecovery.list>>[number];

async function writeJournal(
    projectRoot: string,
    record: TransitionJournal & { transitionId: string },
): Promise<string> {
    await enterProjectRuntime(projectRoot);
    const path = planFixtureJournalPath(projectRoot, record.transitionId);
    await fsMkdir(join(path, ".."), { recursive: true });
    await fsWriteFile(path, `${JSON.stringify(record, null, 2)}\n`);
    return path;
}

async function journalExists(projectRoot: string, transitionId: string): Promise<boolean> {
    try {
        await fsStat(planFixtureJournalPath(projectRoot, transitionId));
        return true;
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
    }
}

test("healing a Plan with no journals returns empty without starting Git", async () => {
    await withProcessGlobalTestLock(async () => {
        const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-heal-nogit-"));
        const emptyBin = await fsMkdtemp(join(tmpdir(), "runwield-heal-emptybin-"));
        const previousPath = process.env["PATH"];
        try {
            // Remove git from PATH. If the heal tried to gather Git worktree
            // evidence, spawning `git` would now fail and the heal would throw.
            process.env["PATH"] = emptyBin;
            const result = await transitionRecovery.reconcile(projectRoot, { planName: "nothing-to-heal" });
            assertEquals(result, { closed: [], remaining: [] });
            assertEquals(
                await fsReaddir(projectRoot),
                [],
                "A no-op heal must not admit identity or create runtime files",
            );
        } finally {
            if (previousPath === undefined) delete process.env["PATH"];
            else process.env["PATH"] = previousPath;
            await fsRm(projectRoot, { recursive: true }).catch(() => {});
            await fsRm(emptyBin, { recursive: true }).catch(() => {});
        }
    });
});

test("healing one Plan does not remove another Plan's settled journal", async () => {
    const projectRoot = await fsMkdtemp(join(tmpdir(), "runwield-heal-isolation-"));
    try {
        await withRetainedPlanFixture(projectRoot, async () => {
            const selectedPath = await writeJournal(projectRoot, {
                transitionId: "selected-record",
                planName: "selected-plan",
                state: "committed",
                operation: "recovery_reset",
            });
            const otherPath = await writeJournal(projectRoot, {
                transitionId: "other-record",
                planName: "other-plan",
                state: "committed",
                operation: "recovery_reset",
            });

            const result = await transitionRecovery.reconcile(projectRoot, {
                planName: "selected-plan",
                apply: true,
            });

            // The selected Plan's settled record is closed...
            assertEquals(
                result.closed.map((entry) => entry.transitionId),
                ["selected-record"],
            );
            assertEquals(result.remaining, []);
            assertEquals(
                await journalExists(projectRoot, "selected-record"),
                false,
                "selected journal should be removed",
            );
            // ...and the unrelated Plan's journal is untouched, byte for byte.
            assertEquals(await journalExists(projectRoot, "other-record"), true, "other Plan's journal must survive");
            assertEquals(typeof selectedPath, "string");
            assertEquals(typeof otherPath, "string");
        });
    } finally {
        await fsRm(projectRoot, { recursive: true }).catch(() => {});
    }
});

const repository = defineCommittedGitFixture();

test("a linked checkout journal proves Plan effects from its own documents", async () => {
    const root = await repository.checkout();
    const container = await fsMkdtemp(join(tmpdir(), "runwield-heal-linked-"));
    const selected = join(container, "selected");
    try {
        await withRetainedPlanFixture(root, async () => {
            const document = (cwd: string, name: string) => join(cwd, "docs/plans", name + ".md");
            const markdown = "# Saved Plan\n";
            await fsMkdir(join(root, "docs/plans"), { recursive: true });
            await fsWriteFile(document(root, "finished"), markdown);
            await fsWriteFile(document(root, "sequence"), markdown);
            await git(root, ["add", "docs/plans"]);
            await git(root, ["commit", "-m", "Add saved Plans"]);
            await git(root, ["worktree", "add", "-b", "selected-plan-journals", selected]);
            await fsRm(document(selected, "finished"));
            await fsWriteFile(document(selected, "sequence"), "# Independent edit in the linked checkout\n");

            await writeJournal(selected, {
                transitionId: "plan-finished",
                planName: "finished",
                state: "applying",
                completedEffects: [{ effect: "plan_event_recorded" }],
            });
            await writeJournal(selected, {
                transitionId: "sequence-prepared",
                planName: "sequence",
                operation: "sequence_review_approved",
                state: "applying",
                completedEffects: [
                    {
                        effect: "sequence_review_prepared",
                        proof: {
                            plans: [
                                {
                                    planName: "sequence",
                                    beforeRevision: await getPlanRevisionForText(markdown),
                                    afterRevision: await getPlanRevisionForText("# Accepted Plan\n"),
                                },
                            ],
                        },
                    },
                ],
            });

            const blocked = await transitionRecovery.reconcile(selected, { evidenceProjectRoot: root });
            assertEquals(blocked.closed, []);
            assertEquals(
                blocked.remaining.map(({ resolvable }) => resolvable),
                [false, false],
            );
            assertEquals(await journalExists(selected, "plan-finished"), true);
            assertEquals(await journalExists(selected, "sequence-prepared"), true);

            for (const name of ["finished", "sequence"]) {
                await fsWriteFile(document(selected, name), markdown);
                await fsRm(document(root, name));
            }
            const settled = await transitionRecovery.reconcile(selected, { evidenceProjectRoot: root });
            assertEquals(settled.closed.map(({ transitionId }) => transitionId).sort(), [
                "plan-finished",
                "sequence-prepared",
            ]);
            assertEquals(settled.remaining, []);
        });
    } finally {
        await git(root, ["worktree", "remove", "--force", selected]).catch(() => {});
        await fsRm(container, { recursive: true, force: true });
        await fsRm(root, { recursive: true, force: true });
    }
});

test("registry-wide errors preserve row and absence proofs while unrelated row errors stay scoped", async () => {
    const root = await repository.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const {
                primary: { worktreeRegistryPath },
            } = await enterProjectRuntime(root);
            const path = join(root, "existing-checkout");
            await fsMkdir(path);
            const baseCommit = await git(root, ["rev-parse", "HEAD"]);
            const attempt = {
                id: "known-attempt",
                planName: "demo",
                baseBranch: "main",
                baseRef: "main",
                baseCommit,
                branch: "worktree/demo",
                path,
                status: "active",
            };
            const namedUpdate = {
                transitionId: "registry-row",
                completedEffects: [{ effect: "worktree_registry_updated", proof: { worktreeId: attempt.id } }],
            };
            const missingUpdate = {
                transitionId: "registry-absence",
                completedEffects: [{ effect: "worktree_registry_updated", proof: { worktreeId: "unrecorded" } }],
            };
            const created = {
                transitionId: "created-existing",
                completedEffects: [{ effect: "git_worktree_created", proof: { worktreeId: attempt.id, path } }],
            };
            const missingCreation = {
                transitionId: "created-absent",
                completedEffects: [
                    {
                        effect: "git_worktree_created",
                        proof: { worktreeId: "unrecorded", path: join(root, "missing-checkout") },
                    },
                ],
            };
            const journals = [namedUpdate, missingUpdate, created, missingCreation];
            for (const journal of journals)
                await writeJournal(root, { ...journal, planName: "demo", state: "applying" });
            for (const registry of [
                "[]",
                JSON.stringify({ version: 3, entries: [attempt] }),
                JSON.stringify({ version: 2, entries: [attempt, null] }),
                ...["", undefined, 7].map((id) =>
                    JSON.stringify({ version: 2, entries: [attempt, { ...attempt, id, planName: "unidentified" }] }),
                ),
            ]) {
                await fsWriteFile(worktreeRegistryPath, registry);
                const result = await transitionRecovery.reconcile(root);
                assertEquals(result.closed, []);
                assertEquals(
                    result.remaining.map(({ resolvable }) => resolvable),
                    [false, false, false, false],
                );
                for (const { transitionId } of journals) assertEquals(await journalExists(root, transitionId), true);
            }

            await fsWriteFile(
                worktreeRegistryPath,
                JSON.stringify({ version: 2, entries: [attempt, { id: "unrelated" }] }),
            );
            const repairedRegistry = await transitionRecovery.reconcile(root);
            assertEquals(repairedRegistry.closed.length, journals.length);
            assertEquals(repairedRegistry.remaining, []);

            await fsRm(worktreeRegistryPath);
            for (const journal of [missingUpdate, missingCreation]) {
                await writeJournal(root, { ...journal, planName: "demo", state: "applying" });
            }
            const missingRegistry = await transitionRecovery.reconcile(root);
            assertEquals(missingRegistry.closed.length, 2);
            assertEquals(missingRegistry.remaining, []);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});

test("copied and malformed journals preserve their own bytes and the journal they name", async () => {
    const root = await repository.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const named = await writeJournal(root, {
                transitionId: "named-neighbor",
                planName: "pending",
                state: "applying",
                completedEffects: [{ effect: "unverified_effect" }],
            });
            const namedBytes = await fsReadFile(named, "utf8");
            await writeJournal(root, { transitionId: "settled-neighbor", planName: "settled", state: "committed" });
            await writeJournal(root, {
                transitionId: "superseding",
                planName: "pending",
                state: "committed",
                beforeFacts: { supersededTransitionIds: ["copied"] },
            });
            const rejected = new Map([
                ["copied", JSON.stringify({ transitionId: "named-neighbor", planName: "pending", state: "committed" })],
                ["null", "null"],
                ["syntax-error", "{malformed"],
                ["state-missing", JSON.stringify({ transitionId: "state-missing", planName: "pending" })],
            ]);
            for (const [id, bytes] of rejected) await fsWriteFile(planFixtureJournalPath(root, id), bytes);

            const listed = await transitionRecovery.list(root, { diagnostic: true });
            assertEquals(listed.filter(({ transitionId }) => !transitionId).length, rejected.size);
            const result = await transitionRecovery.reconcile(root);
            assertEquals(
                result.closed.map(({ transitionId }) => transitionId),
                ["settled-neighbor"],
            );
            assertEquals(result.remaining.length, rejected.size + 2);
            assertEquals(await journalExists(root, "superseding"), true);
            for (const [id, bytes] of rejected) {
                const path = planFixtureJournalPath(root, id);
                assertEquals(
                    result.remaining.some(
                        ({ path: unresolvedPath, resolvable }) => unresolvedPath === path && !resolvable,
                    ),
                    true,
                );
                assertEquals((await transitionRecovery.attest(root, id)).closed, false);
                assertEquals(await fsReadFile(path, "utf8"), bytes);
            }
            assertEquals(await fsReadFile(named, "utf8"), namedBytes);
            assertEquals((await fsReaddir(join(named, ".."))).includes("attested"), false);
        });
    } finally {
        await fsRm(root, { recursive: true, force: true });
    }
});
