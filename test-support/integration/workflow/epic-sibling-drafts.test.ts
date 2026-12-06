import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState } from "../../../src/shared/testing/plan-state-fixture.ts";
import {
    importCanonicalPlanFixture,
    withRetainedPlanFixture,
} from "../../../src/shared/testing/retained-plan-fixture.ts";
import { mkdir as fsMkdir, readFile as fsReadFile, realpath, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { dirname, join } from "node:path";

import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { createWorktreeGitArtifacts, settleWorktreeAttempt } from "../../../src/shared/testing/legacy-worktree.ts";
import { removeWorktreeGitArtifacts } from "@runwield/project-runtime/test-fixtures";
import { updateEntry } from "@runwield/project-runtime/test-fixtures";
import { checkoutPlanning } from "@runwield/plans/checkout-planning";

type PlanFixtureAttribute = string | number | string[];
type PlanFixtureAttributes = Record<string, PlanFixtureAttribute>;

async function writePlan(cwd: string, name: string, attrs: PlanFixtureAttributes, body: string) {
    const path = join(cwd, "docs", "plans", `${name}.md`);
    await fsMkdir(dirname(path), { recursive: true });
    const lines = ["---"];
    for (const [key, value] of Object.entries(attrs)) {
        if (Array.isArray(value)) {
            lines.push(`${key}:`);
            for (const item of value) lines.push(`  - ${JSON.stringify(item)}`);
        } else {
            lines.push(`${key}: ${JSON.stringify(value)}`);
        }
    }
    lines.push("---", "", body);
    await fsWriteFile(path, lines.join("\n"));
}

function childAttrs(order: number, status: string): PlanFixtureAttributes {
    return {
        planId: `plan-child-${order}`,
        classification: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        status,
        parentPlan: "epic",
        order,
        targetBranch: "epic/epic",
        affectedPaths: [],
        createdAt: "2026-01-01T00:00:00.000Z",
    };
}

/** A child worktree as Planner leaves it: the child being planned plus its committed siblings. */
const familyFixture = defineGitFixture(async (repo) => {
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic/01-current", childAttrs(1, "ready_for_work"), "# Current\n");
        await writePlan(repo, "epic/02-approved", childAttrs(2, "approved"), "# Approved\n\nOriginal scope.\n");
        await writePlan(repo, "epic/03-draft", childAttrs(3, "draft"), "# Draft\n");
        await writePlan(repo, "epic/04-started", childAttrs(4, "in_progress"), "# Started\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "Epic family"]);
    });
});

const CURRENT_PATH = "docs/plans/epic/01-current.md";

async function withSiblingWorktree(repo: string, run: (path: string) => Promise<void>) {
    const worktree = await settleWorktreeAttempt(
        repo,
        await createWorktreeGitArtifacts({
            projectRoot: repo,
            planName: "epic/02-approved",
            planId: "plan-child-2",
        }),
    );
    await updateEntry(repo, worktree.id, { status: "planning" });
    try {
        await run(worktree.path);
    } finally {
        await removeWorktreeGitArtifacts({ projectRoot: repo, path: worktree.path, force: true });
    }
}

test("scope moves synchronize an unstarted sibling's registered worktree and survive retry", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await withSiblingWorktree(repo, async (authority) => {
            const sibling = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
            await fsWriteFile(
                sibling!.path,
                sibling!.markdown.replace("Original scope.", "Use the laptop save bridge."),
            );

            for (let attempt = 0; attempt < 2; attempt++) {
                assertEquals(
                    await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
                    ["docs/plans/epic/02-approved.md"],
                );
                const local = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
                const remote = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
                assertEquals(local?.attrs.status, "draft");
                assertEquals(remote?.attrs.status, "draft");
                assertEquals(local?.body, remote?.body);
                assertStringIncludes(remote!.body, "Use the laptop save bridge.");
            }
            const synchronized = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            await seedPlanState(
                authority,
                "epic/02-approved",
                { status: "ready_for_work" },
                {},
                {
                    expectedRevision: synchronized!.revision,
                },
            );
            await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" });
            assertEquals(
                (await checkoutPlanDocuments.open(authority).load("epic/02-approved"))?.attrs.status,
                "ready_for_work",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(repo).load("epic/02-approved"))?.attrs.status,
                "ready_for_work",
            );
            const reapproved = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            await seedPlanState(
                authority,
                "epic/02-approved",
                { status: "in_progress" },
                {},
                {
                    expectedRevision: reapproved!.revision,
                },
            );
            await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" });
            assertEquals(
                (await checkoutPlanDocuments.open(authority).load("epic/02-approved"))?.attrs.status,
                "in_progress",
            );
            assertEquals(
                (await checkoutPlanDocuments.open(repo).load("epic/02-approved"))?.attrs.status,
                "in_progress",
            );
        });
    });
});

test("independent sibling edits merge without losing either planning session's work", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const sibling = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
        const body = "# Original title\n\nContext.\n\nOriginal scope.\n\nVerification.\n";
        await fsWriteFile(sibling!.path, sibling!.markdown.replace(sibling!.body, body));
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "Detailed sibling"]);
        await withSiblingWorktree(repo, async (authority) => {
            const local = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
            const remote = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            await fsWriteFile(local!.path, local!.markdown.replace("Original scope.", "Use the laptop save bridge."));
            await fsWriteFile(remote!.path, remote!.markdown.replace("Original title", "Revised title"));

            await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" });

            const merged = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            assertStringIncludes(merged!.body, "Revised title");
            assertStringIncludes(merged!.body, "Use the laptop save bridge.");
            assertEquals((await checkoutPlanDocuments.open(repo).load("epic/02-approved"))?.body, merged?.body);
        });
    });
});

test("conflicting sibling scope is preserved in both worktrees", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await withSiblingWorktree(repo, async (authority) => {
            const local = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
            const remote = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            const localText = local!.markdown.replace("Original scope.", "Use the laptop save bridge.");
            const remoteText = remote!.markdown.replace("Original scope.", "Use a different persistence design.");
            await fsWriteFile(local!.path, localText);
            await fsWriteFile(remote!.path, remoteText);

            await assertRejects(
                () => checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
                Error,
                "conflicting scope changes",
            );
            assertEquals(await fsReadFile(local!.path, "utf8"), localText);
            assertEquals(await fsReadFile(remote!.path, "utf8"), remoteText);
        });
    });
});

test("a sibling started in its authoritative worktree cannot be reshaped from a stale draft", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await withSiblingWorktree(repo, async (authority) => {
            const remote = await checkoutPlanDocuments.open(authority).load("epic/02-approved");
            await seedPlanState(
                authority,
                "epic/02-approved",
                { status: "in_progress" },
                {},
                {
                    expectedRevision: remote!.revision,
                },
            );
            const local = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
            await fsWriteFile(local!.path, `${local!.markdown}\nMoved scope.\n`);
            await assertRejects(
                () => checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
                Error,
                "has already started",
            );
            assertEquals((await checkoutPlanDocuments.open(authority).load("epic/02-approved"))?.body, remote?.body);
        });
    });
});

test("metadata-only normalization of a started sibling does not block preparation", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const sibling = await checkoutPlanDocuments.open(repo).load("epic/04-started");
        await fsWriteFile(
            sibling!.path,
            sibling!.markdown.replace('classification: "PLANNED_CHANGE"', 'classification: "FEATURE"'),
        );
        assertEquals(
            await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
            ["docs/plans/epic/04-started.md"],
        );
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/04-started"))?.attrs.status, "in_progress");
    });
});

test("an approved sibling whose scope moved goes back to draft and travels with the child", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const approved = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
        await fsWriteFile(
            approved!.path,
            approved!.markdown.replace("Original scope.", "Original scope, plus the parser split out of child 1."),
        );

        const paths = await checkoutPlanning.reconcileSiblingScopes({
            checkoutRoot: repo,
            planName: "epic/01-current",
        });

        assertEquals(paths, ["docs/plans/epic/02-approved.md"]);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/02-approved"))?.attrs.status, "draft");
    });
});

test("an edited draft sibling and a new split-out draft travel with the child unchanged in status", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const draft = await checkoutPlanDocuments.open(repo).load("epic/03-draft");
        await fsWriteFile(draft!.path, `${draft!.markdown}\nMoved here from child 1.\n`);
        await writePlan(repo, "epic/05-split", childAttrs(5, "draft"), "# Split out of child 1\n");

        const paths = await checkoutPlanning.reconcileSiblingScopes({
            checkoutRoot: repo,
            planName: "epic/01-current",
        });

        assertEquals(paths.sort(), ["docs/plans/epic/03-draft.md", "docs/plans/epic/05-split.md"]);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/03-draft"))?.attrs.status, "draft");
    });
});

test("a started sibling stays as it is", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const started = await checkoutPlanDocuments.open(repo).load("epic/04-started");
        await fsWriteFile(started!.path, `${started!.markdown}\nMore scope.\n`);

        const error = await assertRejects(() =>
            checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
        );

        assertStringIncludes(String(error), "epic/04-started has already started (in_progress)");
    });
});

test("a child with no sibling edits carries nothing extra", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await fsWriteFile(join(repo, CURRENT_PATH), "---\nstatus: ready_for_work\n---\n# Edited current\n");

        assertEquals(
            await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
            [],
        );
    });
});

test("preparation derives the selected child path and excludes related artifacts", async () => {
    const repo = await familyFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const started = await checkoutPlanDocuments.open(repo).load("epic/04-started");
        await fsWriteFile(started!.path, `${started!.markdown}\nUpdates to the selected Plan.\n`);
        await fsWriteFile(join(repo, "docs/plans/epic/manual-qa.md"), "# Manual QA\n");
        await writePlan(repo, "epic/nested/child", childAttrs(5, "draft"), "# Nested child\n");
        const sibling = await checkoutPlanDocuments.open(repo).load("epic/02-approved");
        await fsWriteFile(sibling!.path, `${sibling!.markdown}\nMoved scope.\n`);

        assertEquals(
            await checkoutPlanning.reconcileSiblingScopes({
                checkoutRoot: repo,
                planName: "docs/plans/epic/04-started.md",
            }),
            ["docs/plans/epic/02-approved.md"],
        );
    });
});

test("a direct call leaves untracked checkout drafts alone when the selected child is canonical", async () => {
    const repo = await realpath(await familyFixture.checkout());
    await writePlan(repo, "epic", { planId: "plan-epic", classification: "PROJECT", type: "sequence" }, "# Epic\n");
    assertEquals((await importCanonicalPlanFixture(repo, join(repo, "docs/plans"))).kind, "committed");
    const selected = await checkoutPlanDocuments.open(repo).load("epic/01-current");
    assertEquals(selected?.attrs.parentPlan, "epic");
    const untrackedPath = "docs/plans/epic/05-split.md";
    await writePlan(repo, "epic/05-split", childAttrs(5, "draft"), "# New draft in the checkout\n");
    const draft = await fsReadFile(join(repo, untrackedPath), "utf8");
    const status = await git(repo, ["status", "--porcelain", "--", untrackedPath]);
    assertEquals(status, `?? ${untrackedPath}`);

    assertEquals(
        await checkoutPlanning.reconcileSiblingScopes({ checkoutRoot: repo, planName: "epic/01-current" }),
        [],
    );
    assertEquals(await fsReadFile(join(repo, untrackedPath), "utf8"), draft);
    assertEquals(await git(repo, ["status", "--porcelain", "--", untrackedPath]), status);
    assertEquals((await checkoutPlanDocuments.open(repo).load("epic/01-current"))?.revision, selected?.revision);
});
