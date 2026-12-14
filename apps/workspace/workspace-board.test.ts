import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlanState, seedPlan } from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { devPlanCatalog } from "./server/dev-owner-fixtures.ts";
import { type BoardColumnData } from "./components/BoardColumn.tsx";
import { type PlanCardData, detailHref, workspaceHref } from "./components/PlanCard.tsx";
import { type PlanSearchEntry } from "./plan-search.ts";
import { mkdtemp as fsMkdtemp, rm as fsRm } from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { resolveSiblingChildPlanDependencyStates } from "@runwield/plans/format";

import {
    buildBoardGroups,
    buildWorkspaceBoard,
    loadPlanSummaries,
    loadWorkspaceDetail,
    serializePlanSummary,
} from "./server/plan-adapter.ts";
import { PlanBoard, buildPlanBoardSearchIndex } from "./components/Board.tsx";
import { renderMarkdown } from "./components/MarkdownView.tsx";
import { matchingPlanIds, normalizePlanSearchQuery, PLAN_SEARCH_QUERY_PARAM } from "./islands/PlanBoardSearch.tsx";

type WorkspaceBoardColumn = BoardColumnData;

type WorkspaceDependencyState = ReturnType<typeof resolveSiblingChildPlanDependencyStates>[number];

type PlanMetadataFixture = NonNullable<Parameters<typeof seedPlan>[3]>;

type NamedPlan = Pick<Parameters<typeof resolveSiblingChildPlanDependencyStates>[2][number], "name">;

type PlanOrderingFixture = [
    name: string,
    planId: string,
    classification: PlanMetadataFixture["classification"],
    status: PlanMetadataFixture["status"],
];

type ChildOrderingFixture = NamedPlan & Pick<PlanMetadataFixture, "order" | "status">;

test("serializePlanSummary omits absolute paths and surfaces hierarchy/dependency metadata", () => {
    const summary = serializePlanSummary({
        planId: "p1",
        planName: "epic/child",
        relativePath: "docs/plans/epic/child.md",
        path: "/tmp/project/docs/plans/epic/child.md",
        attrs: {
            status: "draft",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            summary: "Child",
            dependencies: ["sibling-id"],
            executionMode: "worktree",
            deliveryEvidence: {
                version: 1,
                mode: "worktree_merge",
                executionCommit: "a".repeat(40),
                targetBranch: "main",
                targetHeadBeforeMerge: "b".repeat(40),
            },
            worktreePath: "/tmp/project-runwield-worktree",
        },
    });
    assertEquals(summary.relativePath, "docs/plans/epic/child.md");
    assertEquals(Object.hasOwn(summary, "path"), false);
    assertEquals(Object.hasOwn(summary.attrs, "worktreePath"), false);
    assertEquals(summary.attrs.executionMode, "worktree");
    assertEquals(summary.attrs.deliveryEvidence, {
        version: 1,
        mode: "worktree_merge",
        executionCommit: "a".repeat(40),
        targetBranch: "main",
        targetHeadBeforeMerge: "b".repeat(40),
    });
    assertEquals(summary.isChild, true);
    assertEquals(summary.hierarchyRole, "child");
    assertEquals(summary.dependsOn, ["sibling-id"]);
    assertEquals(summary.dependencies, ["sibling-id"]);
});

test("buildBoardGroups separates active closed and on-hold Plans", () => {
    const plans = [
        {
            name: "active",
            planName: "active",
            planId: "a",
            status: "draft",
            attrs: {},
            classification: "PLANNED_CHANGE",
        },
        {
            name: "closed",
            planName: "closed",
            planId: "c",
            status: "closed_without_verification",
            attrs: {},
            classification: "PLANNED_CHANGE",
        },
        { name: "hold", planName: "hold", planId: "h", status: "on_hold", attrs: {}, classification: "PLANNED_CHANGE" },
    ];
    const groups = buildBoardGroups(plans);
    assertEquals(
        groups.active.standalone.map((plan: PlanCardData) => plan.planName),
        ["active"],
    );
    assertEquals(
        groups.closed.standalone.map((plan: PlanCardData) => plan.planName),
        ["closed"],
    );
    assertEquals(
        groups.onHold.standalone.map((plan: PlanCardData) => plan.planName),
        ["hold"],
    );
});

test("buildWorkspaceBoard groups top-level cards into status columns and hides resolved children", () => {
    const plans = [
        {
            name: "epic",
            planName: "epic",
            planId: "epic-id",
            status: "draft",
            attrs: { classification: "PROJECT" },
            classification: "PROJECT",
            isEpic: true,
            isChild: false,
            hierarchyRole: "epic",
        },
        {
            name: "epic/child",
            planName: "epic/child",
            planId: "child-id",
            status: "draft",
            attrs: { classification: "PLANNED_CHANGE", parentPlan: "epic" },
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            isEpic: false,
            isChild: true,
            hierarchyRole: "child",
        },
        {
            name: "standalone",
            planName: "standalone",
            planId: "standalone-id",
            status: "ready_for_work",
            attrs: { classification: "PLANNED_CHANGE" },
            classification: "PLANNED_CHANGE",
            isEpic: false,
            isChild: false,
            hierarchyRole: "top-level",
        },
    ];
    const board = buildWorkspaceBoard(plans);
    const draftCards = board.active.columns.find((column: WorkspaceBoardColumn) => column.status === "draft").cards;
    const readyCards = board.active.columns.find(
        (column: WorkspaceBoardColumn) => column.status === "ready_for_work",
    ).cards;
    assertEquals(
        draftCards.map((plan: PlanCardData) => plan.planName),
        ["epic"],
    );
    assertEquals(draftCards[0].childProgress.total, 1);
    assertEquals(
        readyCards.map((plan: PlanCardData) => plan.planName),
        ["standalone"],
    );
});

test("buildWorkspaceBoard keeps closed children with their active Epic instead of closed tab cards", () => {
    const board = buildWorkspaceBoard([
        {
            name: "epic",
            planName: "epic",
            planId: "epic-id",
            status: "in_progress",
            attrs: { classification: "PROJECT", status: "in_progress" },
            classification: "PROJECT",
            isEpic: true,
            isChild: false,
            hierarchyRole: "epic",
        },
        {
            name: "epic/closed-child",
            planName: "epic/closed-child",
            planId: "closed-child-id",
            status: "verified",
            attrs: { classification: "PLANNED_CHANGE", parentPlan: "epic", status: "verified" },
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            isEpic: false,
            isChild: true,
            hierarchyRole: "child",
        },
    ]);
    const inProgressColumn = board.active.columns.find(
        (column: WorkspaceBoardColumn) => column.status === "in_progress",
    );
    const verifiedColumn = board.closed.columns.find((column: WorkspaceBoardColumn) => column.status === "verified");
    assertEquals(
        inProgressColumn.cards.map((plan: PlanCardData) => plan.planId),
        ["epic-id"],
    );
    assertEquals(inProgressColumn.cards[0].childProgress.verified, 1);
    assertEquals(verifiedColumn.cards.length, 0);
});

test("buildWorkspaceBoard keeps orphan children visible for repair outside main status cards", () => {
    const board = buildWorkspaceBoard([
        {
            name: "missing/child",
            planName: "missing/child",
            planId: "orphan-id",
            status: "draft",
            attrs: { classification: "PLANNED_CHANGE", parentPlan: "missing" },
            classification: "PLANNED_CHANGE",
            parentPlan: "missing",
            isEpic: false,
            isChild: true,
            hierarchyRole: "orphan-child",
        },
    ]);
    const draftColumn = board.active.columns.find((column: WorkspaceBoardColumn) => column.status === "draft");
    assertEquals(draftColumn.cards.length, 0);
    assertEquals(
        draftColumn.orphanChildren.map((plan: PlanCardData) => plan.planId),
        ["orphan-id"],
    );
    assertEquals(
        board.active.orphanChildren.map((plan: PlanCardData) => plan.planId),
        ["orphan-id"],
    );
});

test("Plan Board search helpers normalize query and match title name and summary", () => {
    const searchIndex = [
        {
            planId: "fuzzy-id",
            title: "Add Fuzzy Search",
            planName: "plans-ui-fuzzy-search",
            summary: "Filter the board by title, name, or summary",
        },
        {
            planId: "archive-id",
            title: "Archive Plans",
            planName: "implementing-plan-archival",
            summary: "Move closed Plans into an archive folder",
        },
    ];

    assertEquals(normalizePlanSearchQuery("  fuzzy\n search  "), "fuzzy search");
    assertEquals([...matchingPlanIds(searchIndex, "")].sort(), ["archive-id", "fuzzy-id"]);
    assertEquals(matchingPlanIds(searchIndex, "archival").has("archive-id"), true);
    assertEquals(matchingPlanIds(searchIndex, "fuzzy").has("fuzzy-id"), true);
});

test("buildPlanBoardSearchIndex includes top-level cards and orphan repair cards once", () => {
    const searchIndex = buildPlanBoardSearchIndex({
        columns: [
            {
                cards: [{ planId: "epic-id", planName: "epic", title: "Epic", summary: "Parent project" }],
                orphanChildren: [{ planId: "orphan-id", planName: "missing/child", summary: "Repair me" }],
            },
            {
                cards: [{ planId: "epic-id", planName: "epic", title: "Duplicate", summary: "Duplicate" }],
                orphanChildren: [],
            },
        ],
        orphanChildren: [{ planId: "orphan-id", planName: "missing/child", summary: "Repair me" }],
    });

    assertEquals(
        searchIndex.map((entry: PlanSearchEntry) => entry.planId),
        ["epic-id", "orphan-id"],
    );
    assertEquals(searchIndex[1].title, "missing/child");
});

test("workspaceHref preserves token and board search query", () => {
    const url = new URL("http://localhost/plans/plan-id?token=secret&q=fuzzy%20plan&edit=body");
    assertEquals(workspaceHref("/closed", url), "/closed?token=secret&q=fuzzy+plan");
    assertEquals(detailHref({ planId: "plan id" }, url), "/plans/plan%20id?token=secret&q=fuzzy+plan");
    assertEquals(PLAN_SEARCH_QUERY_PARAM, "q");
});

test("workspaceHref omits ephemeral token on owner Project Plan routes", () => {
    const url = new URL("http://localhost/projects/project-id/plans?token=secret&q=fuzzy%20plan");
    assertEquals(workspaceHref("/closed", url), "/projects/project-id/plans/closed?q=fuzzy+plan");
    assertEquals(detailHref({ planId: "plan id" }, url), "/projects/project-id/plans/plan%20id?q=fuzzy+plan");
});

test("loadPlanSummaries marks top-level, Epic, child, and orphan-child hierarchy roles", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await withRetainedPlanFixture(cwd, async () => {
            await seedPlan(cwd, "top", "# Top", { planId: "top-id", classification: "PLANNED_CHANGE" });
            await seedPlan(cwd, "epic", "# Epic", {
                planId: "epic-id",
                classification: "PROJECT",
            });
            await seedPlan(cwd, "epic/child", "# Child", {
                planId: "child-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
            });
            await seedPlan(cwd, "missing/child", "# Orphan", {
                planId: "orphan-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "missing",
            });
            const byId = new Map((await loadPlanSummaries(cwd)).map((plan) => [plan.planId, plan.hierarchyRole]));
            assertEquals(byId.get("top-id"), "top-level");
            assertEquals(byId.get("epic-id"), "epic");
            assertEquals(byId.get("child-id"), "child");
            assertEquals(byId.get("orphan-id"), "orphan-child");
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("loadPlanSummaries preserves the core plan-list order", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const plans: PlanOrderingFixture[] = [
            ["held", "held-id", "FEATURE", "on_hold"],
            ["ready-feature", "ready-feature-id", "FEATURE", "ready_for_work"],
            ["failed-feature", "failed-feature-id", "FEATURE", "failed"],
            ["ready-project", "ready-project-id", "PROJECT", "ready_for_work"],
            ["failed-project", "failed-project-id", "PROJECT", "failed"],
            ["verified", "verified-id", "FEATURE", "verified"],
        ];
        for (const [name, planId, classification, status] of plans) {
            await seedPlan(cwd, name, `# ${name}`, {
                planId,
                classification: classification,
                status: status,
            });
        }

        assertEquals(
            (await loadPlanSummaries(cwd)).map((plan) => plan.name),
            ["failed-project", "failed-feature", "ready-project", "ready-feature", "verified", "held"],
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("loadWorkspaceDetail returns Epic detail with children grouped by status", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await seedPlan(cwd, "epic", "# Epic\n\nBody", {
            planId: "epic-id",
            classification: "PROJECT",
            status: "draft",
            type: "epic",
        });
        await seedPlan(cwd, "epic/child", "# Child", {
            planId: "child-id",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            status: "failed",
        });
        const detail = await loadWorkspaceDetail(cwd, "epic-id");
        assertEquals(detail.detailKind, "epic");
        assertEquals(detail.attrs.type, "epic");
        assertEquals(detail.frontMatter.type, "epic");
        assertEquals(detail.childProgress.total, 1);
        assertEquals(detail.childProgress.byStatus.failed, 1);
        assertEquals(
            detail.childHealth.failed.map((plan: PlanCardData) => plan.planId),
            ["child-id"],
        );
        const failedColumn = detail.childColumns.find((column: WorkspaceBoardColumn) => column.status === "failed");
        assertEquals(
            failedColumn.cards.map((plan: PlanCardData) => plan.planId),
            ["child-id"],
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("workspace adapter exposes Epic dependency health done-enough held and orphan repair metadata", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await withRetainedPlanFixture(cwd, async () => {
            await seedPlan(cwd, "epic", "# Epic", {
                planId: "epic-id",
                classification: "PROJECT",
                status: "on_hold",
                heldFromStatus: "in_progress",
                heldAt: "2026-01-01T00:00:00.000Z",
                holdReason: "paused",
                epicCompletionMode: "done_enough",
                epicDoneEnoughSummary: "Enough value shipped",
                epicDoneEnoughAt: "2026-01-02T00:00:00.000Z",
            });
            await seedPlan(cwd, "epic/01-done", "# Done", {
                planId: "done-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                status: "verified",
                verifiedAt: "2026-01-01T00:00:00.000Z",
                deliveryEvidence: { version: 1, mode: "non_git_in_place" },
            });
            await seedPlan(cwd, "epic/02-blocked", "# Blocked", {
                planId: "blocked-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                status: "draft",
                dependencies: ["01-done", "03-held", "04-missing"],
            });
            await seedPlan(cwd, "epic/03-held", "# Held", {
                planId: "held-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "epic",
                status: "on_hold",
                holdReason: "child paused",
            });
            await seedPlan(cwd, "missing/child", "# Orphan", {
                planId: "orphan-id",
                classification: "PLANNED_CHANGE",
                parentPlan: "missing",
                status: "draft",
                dependencies: ["other"],
            });

            const detail = await loadWorkspaceDetail(cwd, "epic-id");
            const blocked = detail.children.find((child: PlanCardData) => child.planId === "blocked-id");
            assertEquals(detail.doneEnough, true);
            assertEquals(
                detail.childHealth.held.map((child: PlanCardData) => child.planId),
                ["held-id"],
            );
            assertEquals(
                detail.childHealth.blocked.map((child: PlanCardData) => child.planId),
                ["blocked-id"],
            );
            assertEquals(
                detail.childHealth.missingDependencies.map((child: PlanCardData) => child.planId),
                ["blocked-id"],
            );
            assertEquals(
                blocked.dependencyStates.map((entry: WorkspaceDependencyState) => entry.state),
                ["verified", "unverified", "missing"],
            );

            const orphan = await loadWorkspaceDetail(cwd, "orphan-id");
            assertEquals(orphan.hierarchyRole, "orphan-child");
            assertEquals(orphan.parentResolved, false);
            assertStringIncludes(orphan.orphanReason, "missing");
            assertEquals(orphan.dependencyStates, [{ dependency: "other", state: "missing" }]);
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("renderMarkdown renders links and escapes unsafe markdown input", () => {
    const html = renderMarkdown(
        "# Title\n\nParagraph <script>alert(1)</script> with [RunWield](https://runwield.dev) and [bad](javascript:alert(1))\n\n- one\n- two\n\n```\ncode\n```",
    );
    assertStringIncludes(html, "<h1");
    assertStringIncludes(html, "&lt;script&gt;alert(1)&lt;/script&gt;");
    assertStringIncludes(html, 'href="https://runwield.dev"');
    assertStringIncludes(html, 'href="#"');
    assertStringIncludes(html, "<pre");
});

test("Workspace Markdown preserves wrapped nested lists, full link URLs, and inline images", () => {
    const html = renderMarkdown(
        "- Parent item\n  continues here\n  - Child item\n- Next item\n\n[wiki](https://en.wikipedia.org/wiki/Function_(mathematics))\n\n![diagram](https://example.com/diagram.png)",
    );
    assertStringIncludes(html, "Parent item continues here");
    assertEquals(
        /<ul[^>]*>[\s\S]*<ul[^>]*>\s*<li[^>]*>Child item<\/li>\s*<\/ul>[\s\S]*Next item[\s\S]*<\/ul>/.test(html),
        true,
    );
    assertStringIncludes(html, 'href="https://en.wikipedia.org/wiki/Function_(mathematics)"');
    assertStringIncludes(html, "<img");
    assertStringIncludes(html, 'src="https://example.com/diagram.png"');
});

test("Epic detail order ignores filename prefixes and status and follows metadata edits", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "child-order-board-"));
    try {
        await seedPlan(cwd, "epic", "# Epic", { planId: "epic-id", classification: "PROJECT" });
        const children: ChildOrderingFixture[] = [
            { name: "99-first", order: 1, status: "draft" },
            { name: "middle", order: 2, status: "ready_for_work" },
            { name: "01-last", order: 10, status: "failed" },
        ];
        for (const child of children) {
            await seedPlan(cwd, `epic/${child.name}`, `# ${child.name}`, {
                planId: child.name,
                parentPlan: "epic",
                order: child.order,
                status: child.status,
            });
        }
        const before = await loadWorkspaceDetail(cwd, "epic-id");
        assertEquals(
            before.children.map((child: NamedPlan) => child.name),
            ["epic/99-first", "epic/middle", "epic/01-last"],
        );
        const last = await checkoutPlanDocuments.open(cwd).load("epic/01-last");
        await seedPlanState(cwd, "epic/01-last", { order: 0 }, {}, { expectedRevision: last!.revision });
        const after = await loadWorkspaceDetail(cwd, "epic-id");
        assertEquals(
            after.children.map((child: NamedPlan) => child.name),
            ["epic/01-last", "epic/99-first", "epic/middle"],
        );
        assertEquals(
            after.children.map((child: PlanCardData) => child.planId),
            ["01-last", "99-first", "middle"],
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Board keeps healthy cards beside named escaped document diagnostics", () => {
    const catalog = devPlanCatalog("mixed");
    const markup = renderToStaticMarkup(
        createElement(PlanBoard, {
            board: { screens: buildWorkspaceBoard(catalog.plans), diagnostics: catalog.diagnostics },
            view: "active",
            url: "http://workspace.local/projects/dev-project/plans",
            staticRender: true,
        }),
    );
    assertStringIncludes(markup, 'aria-label="Plan document warnings"');
    assertStringIncludes(markup, "healthy-navigation-fixture");
    assertStringIncludes(markup, "/projects/dev-project/plans/healthy-navigation-fixture");
    assertStringIncludes(markup, "broken-without-id");
    assertStringIncludes(markup, "bad indentation of a mapping entry (5:16)");
    assertStringIncludes(markup, "&lt;img src=x onerror=alert(1)&gt;");
    assertEquals(markup.includes("<img src=x"), false);
    assertEquals(markup.includes("Plan Board failed to load"), false);
});

test("Board refresh variants remove corrected or deleted diagnostics and preserve all-malformed warnings", () => {
    for (const variant of ["corrected", "deleted", "all-malformed"] as const) {
        const catalog = devPlanCatalog(variant);
        const markup = renderToStaticMarkup(
            createElement(PlanBoard, {
                board: { screens: buildWorkspaceBoard(catalog.plans), diagnostics: catalog.diagnostics },
                view: "active",
                url: "http://workspace.local/projects/dev-project/plans",
                staticRender: true,
            }),
        );
        assertEquals(markup.includes('aria-label="Plan document warnings"'), variant === "all-malformed");
        assertEquals(markup.includes("healthy-navigation-fixture"), variant !== "all-malformed");
        assertEquals(markup.includes("corrected-fixture"), variant === "corrected");
    }
});

test("admitted package Board keeps healthy Plans beside diagnostics and ignores repository delivery copies", async () => {
    const { packageFixture, create, tree } =
        await import("../../test-support/integration/plans/testing/plan-package-fixture.ts");
    const { checkoutPlanAccess } = await import("@runwield/plans/checkout-access");
    const { loadBoard } = await import("./server/plan-adapter.ts");
    const { mkdir, writeFile } = await import("node:fs/promises");
    const f = await packageFixture();
    try {
        await create(f.identity, { definition: { classification: "PLANNED_CHANGE", status: "draft" } });
        await mkdir(join(f.root, "docs/plans"), { recursive: true });
        await writeFile(join(f.root, "docs/plans/one.md"), "# Stale repository delivery copy\n");
        const broken = await create(f.identity, { planId: "broken", name: "broken" });
        await writeFile(join(broken.path, "plan.wld.json"), "{");
        const before = await tree(f.root);
        await checkoutPlanAccess.withReadScope(f.root, async () => {
            const board = await loadBoard(f.root);
            assertEquals(board.plans.length, 1);
            assertEquals(board.plans[0].planId, "plan-one");
            assertEquals(board.diagnostics.length, 1);
            const detail = await loadWorkspaceDetail(f.root, "plan-one", { reviewOnly: true });
            assertStringIncludes(detail.body, "Prose — 世界");
        });
        assertEquals(await tree(f.root), before);
    } finally {
        await f.cleanup();
    }
});
