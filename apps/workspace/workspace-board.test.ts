import { projects } from "@runwield/projects";
import { openPlanStore } from "@runwield/plan-store";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { ok } from "node:assert/strict";
import { loadBoard } from "./server/plan-adapter.ts";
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

test("serializePlanSummary omits absolute paths and surfaces hierarchy/dependency metadata", () => {
    const summary = serializePlanSummary({
        planId: "p1",
        planName: "epic/child",
        relativePath: "epic / child",
        path: "/tmp/project/docs/plans/epic/child.md",
        attrs: {
            status: "draft",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            parentPlanId: "epic-id",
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
        },
    });
    assertEquals(summary.relativePath, "epic / child");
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
    const groups = buildBoardGroups(plans.map((plan) => ({ ...plan, hierarchyRole: "top-level" })));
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
            parentPlanId: "epic-id",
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
            parentPlanId: "epic-id",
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

test("Board and Epic detail show the saved hierarchy, child order, progress and dependencies", async (t) => {
    const root = await fsMkdtemp(join(tmpdir(), "workspace-family-"));
    t.after(() => fsRm(root, { recursive: true, force: true }));
    const { plans } = openPlanStore(await projects.open(root));
    const epic = await plans.write({ name: "epic", type: "epic", body: "# Epic" });
    const single = await plans.write({ name: "standalone", body: "# Standalone" });
    const parentId = epic.id;
    const held = await plans.write({ name: "a-last", body: "# Held", parentId, initialSettings: { order: 3 } });
    const done = await plans.write({ name: "z-first", body: "# Delivered", parentId, initialSettings: { order: 1 } });
    const child = await plans.write({
        name: "middle",
        body: "# Work",
        parentId,
        initialSettings: { order: 2 },
        dependencies: [done.id, held.id],
    });
    const writer = await plans.lock(done.id, "attest");
    await plans.advance(writer, { type: "user_verify", at: new Date().toISOString(), note: "Done" });
    await plans.unlock(writer);
    const lock = await plans.lock(held.id, "pause");
    await plans.advance(lock, { type: "set_status", status: "on_hold", reason: "Deferred" });
    await plans.unlock(lock);
    const summaries = await loadPlanSummaries(root);
    assertEquals(summaries.find((row) => row.planId === single.id)?.hierarchyRole, "top-level");
    assertEquals(summaries.find((row) => row.planId === child.id)?.parentPlanId, parentId);
    const detail = await loadWorkspaceDetail(root, parentId);
    ok("children" in detail);
    assertEquals(detail.detailKind, "epic");
    assertEquals(detail.attrs.type, "epic");
    assertEquals(
        detail.children.map((row) => row.planId),
        [done.id, child.id, held.id],
    );
    assertEquals(detail.childProgress.total, 3);
    assertEquals(detail.childProgress.userVerified, 1);
    assertEquals(
        detail.childHealth.held.map((row) => row.planId),
        [held.id],
    );
    assertEquals(
        detail.childHealth.blocked.map((row) => row.planId),
        [child.id],
    );
    assertEquals(
        detail.children.find((row) => row.planId === child.id)?.dependencyStates.map((entry) => entry.state),
        ["verified", "unverified"],
    );
    assertEquals(
        detail.childColumns.find((column) => column.status === "on_hold")?.cards.map((row) => row.planId),
        [held.id],
    );
});

test("Board isolates broken metadata, ignores delivery copies and reads repairs on refresh", async (t) => {
    const root = await fsMkdtemp(join(tmpdir(), "workspace-copies-"));
    t.after(() => fsRm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const one = await plans.write({ name: "one", body: "# Prose — 世界" });
    const broken = await plans.write({ name: "broken", body: "# Broken" });
    await mkdir(join(root, "docs/plans"), { recursive: true });
    const copy = join(root, "docs/plans/one.md");
    await writeFile(copy, "# Stale repository delivery copy");
    const path = join(project.path, "plans", broken.name, broken.id + ".json");
    const saved = await readFile(path, "utf8");
    await writeFile(path, "{");
    const board = await loadBoard(root);
    assertEquals(
        board.plans.map((row) => row.planId),
        [one.id],
    );
    assertEquals(
        board.diagnostics.map((d) => d.planId),
        [broken.id],
    );
    const detail = await loadWorkspaceDetail(root, one.id, { reviewOnly: true });
    assertEquals(detail.body, one.body);
    assertEquals(JSON.stringify(detail).includes(root), false);
    assertEquals(JSON.stringify(detail).includes(project.path), false);
    assertEquals(await readFile(copy, "utf8"), "# Stale repository delivery copy");
    assertEquals(await readFile(path, "utf8"), "{");
    await writeFile(path, saved);
    const refreshed = await loadBoard(root);
    assertEquals(refreshed.plans.length, 2);
    assertEquals(refreshed.diagnostics, []);
});
