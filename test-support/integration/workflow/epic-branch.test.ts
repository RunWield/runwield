import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { enterProjectRuntime } from "@runwield/project-runtime/layout";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { mkdir as fsMkdir, mkdtemp as fsMkdtemp, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { tmpdir } from "node:os";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../../assertions.ts";
import { dirname, join } from "node:path";

import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import { checkoutEpicBranches } from "@runwield/plans/checkout-epic-branches";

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

function epicAttrs(extra: PlanFixtureAttributes = {}): PlanFixtureAttributes {
    return {
        planId: "plan-epic",
        classification: "PROJECT",
        complexity: "HIGH",
        status: "ready_for_work",
        affectedPaths: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        ...extra,
    };
}

function childAttrs(order: number, extra: PlanFixtureAttributes = {}): PlanFixtureAttributes {
    return {
        planId: `plan-child-${order}`,
        classification: "PLANNED_CHANGE",
        complexity: "MEDIUM",
        status: "draft",
        parentPlan: "epic",
        order,
        affectedPaths: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        ...extra,
    };
}

const repoFixture = defineGitFixture(async (repo) => {
    await fsWriteFile(join(repo, "README.md"), "# Fixture\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "primary"]);
});

async function filesOnRef(repo: string, ref: string): Promise<string[]> {
    return (await git(repo, ["ls-tree", "-r", "--name-only", ref])).split("\n").filter(Boolean);
}

test("existing Epic branches refresh publication before seeding another child", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const remote = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        await git(remote, ["init", "--bare", "--initial-branch=main"]);
        await git(repo, ["remote", "add", "origin", remote]);
        await git(repo, ["push", "origin", "main", "main:epic/epic"]);
        await git(repo, ["branch", "epic/epic", "main"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Epic\n");
        await writePlan(repo, "epic/02-next", childAttrs(2, { targetBranch: "epic/epic" }), "# Next\n");
        const publisher = await repoFixture.checkout();
        await git(publisher, ["remote", "add", "origin", remote]);
        await git(publisher, ["switch", "-c", "epic/epic"]);
        await fsWriteFile(join(publisher, "published.js"), "previous child\n");
        await git(publisher, ["add", "."]);
        await git(publisher, ["commit", "-m", "previous child publication"]);
        await git(publisher, ["push", "origin", "epic/epic"]);
        const published = await git(publisher, ["rev-parse", "HEAD"]);

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assert(result.kind === "ready");
        assertEquals(result.seededChildren, ["epic/02-next"]);
        await git(repo, ["merge-base", "--is-ancestor", published, "origin/epic/epic"]);
        assertStringIncludes(await git(repo, ["show", "origin/epic/epic:published.js"]), "previous child");
    });
});

test("an unstarted Epic gets its own branch from the latest primary branch with its drafts on it", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        const primaryHead = await git(repo, ["rev-parse", "main"]);
        await writePlan(repo, "epic", epicAttrs(), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1), "# First\n");
        await writePlan(repo, "epic/02-second", childAttrs(2), "# Second\n");
        const statusBefore = await git(repo, ["status", "--porcelain"]);

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assert(result.kind === "ready");
        assertEquals(result.branch, "epic/epic");
        assertEquals(result.created, true);
        assertEquals(result.seededChildren.sort(), ["epic/01-first", "epic/02-second"]);
        const epic = await checkoutPlanDocuments.open(repo).load("epic");
        assertEquals(epic?.attrs.targetBranch, "epic/epic");
        assertEquals(epic?.attrs.epicBaseCommit, primaryHead);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/01-first"))?.attrs.targetBranch, "epic/epic");
        // The seed commit carries the Epic requirements and child drafts above the primary head.
        assertEquals(await git(repo, ["rev-parse", "epic/epic^"]), primaryHead);
        const onBranch = await filesOnRef(repo, "epic/epic");
        assert(onBranch.includes("docs/plans/epic/01-first.md"));
        assert(onBranch.includes("docs/plans/epic/02-second.md"));
        assert(onBranch.includes("docs/plans/epic.md"));
        // The user's checkout did not move and its files were not staged or rewritten by Git.
        assertEquals(await git(repo, ["branch", "--show-current"]), "main");
        assertEquals(await git(repo, ["rev-parse", "main"]), primaryHead);
        assertEquals(await git(repo, ["diff", "--cached", "--name-only"]), "");
        assertStringIncludes(statusBefore, "docs/");
    });
});

test("preparing the Epic branch again changes nothing", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { targetBranch: "epic/epic" }), "# First\n");
        await checkoutEpicBranches.prepare(repo, "epic");
        const head = await git(repo, ["rev-parse", "epic/epic"]);

        const again = await checkoutEpicBranches.prepare(repo, "epic");

        assert(again.kind === "ready");
        assertEquals(again.created, false);
        assertEquals(again.seededChildren, []);
        assertEquals(await git(repo, ["rev-parse", "epic/epic"]), head);
    });
});

test("an existing Epic branch is used as it is and only missing drafts are added", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "-c", "epic/epic"]);
        await writePlan(
            repo,
            "epic/01-first",
            childAttrs(1, { targetBranch: "epic/epic", status: "validated" }),
            "# Done\n",
        );
        await fsWriteFile(join(repo, "feature.js"), "export const done = true;\n");
        await git(repo, ["add", "."]);
        await git(repo, ["commit", "-m", "first child delivered"]);
        const branchHead = await git(repo, ["rev-parse", "HEAD"]);
        await git(repo, ["switch", "main"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { targetBranch: "epic/epic" }), "# Stale primary draft\n");
        await writePlan(repo, "epic/02-second", childAttrs(2, { targetBranch: "epic/epic" }), "# Second\n");

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assert(result.kind === "ready");
        assertEquals(result.created, false);
        assertEquals(result.seededChildren, ["epic/02-second"]);
        assertEquals(await git(repo, ["rev-parse", "epic/epic^"]), branchHead);
        const delivered = await git(repo, ["show", "epic/epic:docs/plans/epic/01-first.md"]);
        assertStringIncludes(delivered, "# Done");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.epicBaseCommit, undefined);
    });
});

test("a checked-out Epic branch is never moved under that checkout", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["branch", "epic/epic"]);
        const linked = `${repo}-linked`;
        await git(repo, ["worktree", "add", linked, "epic/epic"]);
        await enterProjectRuntime(linked);
        const head = await git(repo, ["rev-parse", "epic/epic"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { targetBranch: "epic/epic" }), "# First\n");

        const error = await assertRejects(() => checkoutEpicBranches.prepare(repo, "epic"));

        assertStringIncludes(String(error), "is checked out at");
        assertEquals(await git(repo, ["rev-parse", "epic/epic"]), head);
    });
});

test("an Epic whose children already started without a branch keeps legacy delivery", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic", epicAttrs(), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { status: "validated" }), "# Done\n");
        await writePlan(repo, "epic/02-second", childAttrs(2), "# Second\n");

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assertEquals(result, { kind: "none", reason: "started_without_branch" });
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.targetBranch, undefined);
        assertEquals(await git(repo, ["branch", "--list", "epic/epic"]), "");
    });
});

test("an Epic whose default branch cannot be created records nothing and keeps legacy delivery", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        // No `main` anywhere and an origin with no default branch: there is no primary branch to start from.
        await git(repo, ["branch", "-m", "main", "trunk"]);
        const remote = `${repo}-origin.git`;
        await git(repo, ["init", "--bare", remote]);
        await git(repo, ["remote", "add", "origin", remote]);
        await writePlan(repo, "epic", epicAttrs(), "# Epic\n");
        await writePlan(repo, "epic/01-first", childAttrs(1), "# First\n");

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assert(result.kind === "none");
        assertEquals(result.reason, "branch_unavailable");
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.targetBranch, undefined);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/01-first"))?.attrs.targetBranch, undefined);
    });
});

test("a draft committed before it had an identity is replaced on the Epic branch by its identified copy", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic", epicAttrs(), "# Epic\n");
        const { planId: _planId, ...unidentified } = childAttrs(1);
        await writePlan(repo, "epic/01-first", unidentified, "# First\n");
        await git(repo, ["add", "docs"]);
        await git(repo, ["commit", "-m", "hand-written Epic"]);

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assert(result.kind === "ready");
        assertEquals(result.seededChildren, ["epic/01-first"]);
        const local = await checkoutPlanDocuments.open(repo).load("epic/01-first");
        assert(local?.attrs.planId);
        const onBranch = await git(repo, ["show", "epic/epic:docs/plans/epic/01-first.md"]);
        assertStringIncludes(onBranch, String(local?.attrs.planId));
    });
});

test("a Sequence gets no branch unless the user named one", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await writePlan(repo, "epic", epicAttrs({ type: "sequence" }), "# Sequence\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { status: "ready_for_work" }), "# First\n");

        const result = await checkoutEpicBranches.prepare(repo, "epic");

        assertEquals(result, { kind: "none", reason: "sequence_without_branch" });
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic"))?.attrs.targetBranch, undefined);
        assertEquals((await checkoutPlanDocuments.open(repo).load("epic/01-first"))?.attrs.targetBranch, undefined);
        assertEquals(await git(repo, ["branch", "--list", "epic/epic"]), "");
    });
});

test("branch preparation keeps existing branch Epic requirements instead of the primary copy", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "-c", "epic/epic"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Branch requirements\n");
        await git(repo, ["add", "docs/plans/epic.md"]);
        await git(repo, ["commit", "-m", "branch requirements"]);
        await git(repo, ["switch", "main"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Stale primary requirements\n");
        await writePlan(repo, "epic/01-first", childAttrs(1, { targetBranch: "epic/epic" }), "# First\n");
        await checkoutEpicBranches.prepare(repo, "epic");
        assertStringIncludes(await git(repo, ["show", "epic/epic:docs/plans/epic.md"]), "# Branch requirements");
    });
});

test("branch preparation seeds missing Epic requirements even when no child drafts are pending", async () => {
    const repo = await repoFixture.checkout();
    return await withRetainedPlanFixture(repo, async () => {
        await git(repo, ["switch", "-c", "epic/epic"]);
        await writePlan(repo, "epic/01-first", childAttrs(1, { targetBranch: "epic/epic" }), "# First\n");
        await git(repo, ["add", "docs/plans/epic/01-first.md"]);
        await git(repo, ["commit", "-m", "existing child draft"]);
        await git(repo, ["switch", "main"]);
        await writePlan(repo, "epic", epicAttrs({ targetBranch: "epic/epic" }), "# Epic requirements\n");
        await writePlan(
            repo,
            "epic/01-first",
            childAttrs(1, { targetBranch: "epic/epic" }),
            "# Same identified child\n",
        );
        const result = await checkoutEpicBranches.prepare(repo, "epic");
        assert(result.kind === "ready");
        assertEquals(result.seededChildren, []);
        assertStringIncludes(await git(repo, ["show", "epic/epic:docs/plans/epic.md"]), "# Epic requirements");
    });
});
