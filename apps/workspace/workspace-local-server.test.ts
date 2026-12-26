import { rejects } from "node:assert/strict";
import { PLAN_UI_TOKEN_HEADER } from "@runwield/browser-review/server/request";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { loadBoard, loadWorkspaceDetail, workspaceMetadata as _workspaceMetadata } from "./server/plan-adapter.ts";
import { PlanBoard } from "./components/Board.tsx";
import { PlanBoardToolbar } from "./components/PlanBoardToolbar.tsx";

import { PlanDetail } from "./components/PlanDetail.tsx";

import { createWorkspaceApp } from "./server.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";

const importedPlanRepo = defineCommittedGitFixture({ "README.md": "Imported Plan repository\n" });

test("local Workspace reads the saved Plan Catalog and leaves fresh checkouts empty", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-local-catalog-"));
    try {
        await rejects(loadBoard(cwd), /Project not found/);
        assertEquals(await fsReaddir(cwd), []);
        const { plans } = openPlanStore(await projects.open(cwd));
        const saved = await plans.write({ name: "saved", body: "# Saved Plan" });
        await fsMkdir(join(cwd, "docs", "plans"), { recursive: true });
        await fsWriteFile(join(cwd, "docs", "plans", "other.md"), "# Checkout copy");
        const board = await loadBoard(cwd);
        assertEquals(
            board.plans.map(({ planId }) => planId),
            [saved.id],
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace wrapper protects page routes and serves public assets without token", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        await plans.write({
            name: "workspace-card",
            body: "# Workspace Card\n\n## Context\n\nSSR card",
            settings: { summary: "SSR card", complexity: "MEDIUM" },
        });
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();
        const rejected = await app(new Request("http://localhost/"));
        assertEquals(rejected.status, 401);
        const pageResponse = await app(new Request("http://localhost/?token=secret&q=workspace"));
        const pageBody = await pageResponse.text();
        if (pageResponse.status === 503) {
            assertStringIncludes(pageBody, "Workspace Astro build unavailable");
        } else {
            assertEquals(pageResponse.status, 200);
            assertStringIncludes(pageBody, "workspace-card");
        }
        const tokensCss = await app(new Request("http://localhost/tokens.css"));
        assertEquals(tokensCss.status, 200);
        assertStringIncludes(await tokensCss.text(), "--rw-font-sans:");
        const componentsCss = await app(new Request("http://localhost/components.css"));
        assertEquals(componentsCss.status, 200);
        assertStringIncludes(await componentsCss.text(), ".primary-action");
        const shellUrl = "http://localhost/workspace-shell.js";
        const shell = await app(new Request(shellUrl));
        assertEquals(shell.status, 200);
        const sidebarImport = new Bun.Transpiler({ loader: "js" })
            .scanImports(await shell.text())
            .find(({ path }) => /\/sidebar-motion\.[jt]s$/.test(path))?.path;
        if (!sidebarImport) throw new Error("Workspace shell is missing its sidebar motion import");
        const sidebarMotion = await app(new Request(new URL(sidebarImport, shellUrl)));
        assertEquals(sidebarMotion.status, 200);
        assertEquals(sidebarMotion.headers.get("content-type"), "text/javascript; charset=utf-8");
        const sidebarScript = await sidebarMotion.text();
        assertStringIncludes(sidebarScript, "export function animateSidebarChange");
        assertEquals(new Bun.Transpiler({ loader: "js" }).scan(sidebarScript).exports, ["animateSidebarChange"]);
        const panelIcon = await app(new Request("http://localhost/design-system/panel-icon.ts"));
        assertEquals(panelIcon.status, 200);
        assertEquals(panelIcon.headers.get("content-type"), "text/javascript; charset=utf-8");
        assertStringIncludes(await panelIcon.text(), "export const PANEL_ICON_PATHS");
        const workspaceCss = await app(new Request("http://localhost/workspace.css"));
        assertEquals(workspaceCss.status, 200);
        assertStringIncludes(await workspaceCss.text(), ".workspace-shell");
        const themeCss = await app(new Request("http://localhost/theme.css"));
        assertEquals(themeCss.status, 200);
        assertEquals(themeCss.headers.get("cache-control"), "no-store");
        assertStringIncludes(await themeCss.text(), "--rw-theme-name:");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("PlanBoard SSR renders status column board cards", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const saved = await plans.write({
            name: "workspace-card",
            body: "# Workspace Card\n\n## Context\n\nSSR card\n\nBody",
            settings: { summary: "SSR card", complexity: "MEDIUM" },
        });
        const board = await loadBoard(cwd);
        const html = renderToStaticMarkup(
            React.createElement(PlanBoard, {
                board,
                view: "active",
                url: "http://localhost/?token=secret&q=workspace",
                staticRender: true,
            }),
        );
        const toolbarHtml = renderToStaticMarkup(
            React.createElement(PlanBoardToolbar, {
                board,
                view: "active",
                url: "http://localhost/?token=secret&q=workspace",
            }),
        );
        assertStringIncludes(toolbarHtml, 'aria-label="Search Plans"');
        assertStringIncludes(toolbarHtml, 'value="workspace"');
        assertEquals(html.includes("matching Plan"), false);
        assertEquals(html.includes("searchable Plan"), false);
        assertStringIncludes(html, `data-plan-search-card="${saved.id}"`);
        assertStringIncludes(html, `href="/plans/${saved.id}?token=secret&amp;q=workspace"`);
        assertStringIncludes(html, "Draft");
        assertStringIncludes(html, "Ready for Work");
        assertStringIncludes(html, "workspace-card");
        assertStringIncludes(html, "SSR card");
        assertStringIncludes(html, 'class="complexity-label complexity-medium"');
        assertStringIncludes(html, 'data-plan-board="true"');
        assertStringIncludes(html, 'data-action-target-status="draft"');
        assertEquals(html.includes("Move to Feedback"), false);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace page routes require Astro handler instead of static React fallback", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const saved = await projects.open(cwd);
        const { plans } = openPlanStore(saved);
        const one = await plans.write({ name: "one", body: "# Healthy Plan" });
        const two = await plans.write({ name: "two", body: "# Corrupt Plan" });
        await fsWriteFile(join(saved.path, "plans", two.name, `${two.id}.json`), "{ invalid JSON");
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();
        const response = await app(new Request("http://localhost/?token=secret"));
        const body = await response.text();
        if (response.status === 503) {
            assertStringIncludes(body, "Workspace Astro build unavailable");
            assertEquals(body.includes(saved.path), false);
        } else {
            assertEquals(response.status, 200);
            assertStringIncludes(body, one.id);
            assertStringIncludes(body, "Cannot read plan");
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace API and detail route return readable editable Plan body metadata", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const dependency = await plans.write({ name: "sibling-plan", body: "# Dependency" });
        const detail = await plans.write({
            name: "detail",
            body: "# Detail\n\nReadable body with [RunWield](https://runwield.dev)",
            dependencies: [dependency.id],
            settings: { complexity: "HIGH", summary: "Detail summary" },
        });
        const board = await loadBoard(cwd);
        assertEquals(board.plans.length, 2);

        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();
        const api = await app(
            new Request(`http://localhost/api/plans/${detail.id}`, {
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret" },
            }),
        );
        assertEquals(api.status, 200);
        const apiBody = await api.json();
        assertEquals(apiBody.plan.readOnly, true);
        assertEquals(typeof apiBody.plan.bodyHash, "string");
        assertEquals(apiBody.plan.capabilities.bodyEditing, true);
        assertEquals(Object.hasOwn(apiBody.plan, "path"), false);
        assertEquals(Object.hasOwn(apiBody.plan.frontMatter, "worktreePath"), false);
        assertEquals(Object.hasOwn(apiBody.plan.attrs, "worktreePath"), false);
        const plan = await loadWorkspaceDetail(cwd, detail.id);
        const html = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan,
                url: `http://localhost/plans/${detail.id}?token=secret`,
                staticRender: true,
            }),
        );
        assertStringIncludes(html, "Readable body");
        assertStringIncludes(html, "data-plannotator-plan-body");
        assertStringIncludes(html, "data-plannotator-plan-body-json");
        assertStringIncludes(html, "data-plannotator-plan-body-root");
        assertStringIncludes(html, "Readable body");
        assertStringIncludes(html, `data-plan-id="${detail.id}"`);
        assertStringIncludes(html, 'data-plannotator-renderer="ssr-fallback"');
        assertStringIncludes(html, 'class="markdown-view"');
        assertStringIncludes(html, 'class="complexity-label complexity-high"');
        assertStringIncludes(html, 'href="https://runwield.dev"');
        assertStringIncludes(html, ">RunWield</a>");
        assertStringIncludes(html, ">Put on hold</button>");
        assertEquals(html.includes(">Mark as User Verified</button>"), false);
        await plans.approve(detail.id, approvalHash(detail.body));
        const approvedHtml = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan: await loadWorkspaceDetail(cwd, detail.id),
                url: `http://localhost/plans/${detail.id}?token=secret`,
                staticRender: true,
            }),
        );
        assertStringIncludes(approvedHtml, ">Mark as User Verified</button>");
        assertStringIncludes(html, 'class="danger-action lifecycle-action"');
        assertStringIncludes(html, ">Close without verification</button>");
        assertStringIncludes(html, 'class="detail-title-row"');
        assertStringIncludes(html, "&lt; Back</a>");
        assertStringIncludes(html, 'class="detail-close-link"');
        assertStringIncludes(html, 'aria-label="Close plan detail"');
        assertStringIncludes(html, ">X</a>");
        assertEquals(html.includes(">Close</a>"), false);
        assertEquals(html.includes("Front matter summary"), false);
        assertStringIncludes(html, "Identity");
        assertStringIncludes(html, "Planning");
        assertStringIncludes(html, "Hierarchy &amp; dependencies");
        assertStringIncludes(html, "Lifecycle");
        assertEquals(html.includes("Execution worktree"), false);
        assertStringIncludes(html, "Review");
        assertEquals(html.includes("Additional metadata"), false);
        assertStringIncludes(html, "Plan ID");
        assertStringIncludes(html, detail.id);
        assertStringIncludes(html, "Depends on");
        assertStringIncludes(html, "sibling-plan");
        assertEquals(html.includes("Execution baseline tree"), false);
        assertEquals(html.includes("runwield/worktree/detail"), false);
        assertEquals(html.includes("Custom Priority"), false);
        assertEquals(html.includes("/tmp/secret-worktree-path"), false);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("PlanDetail derives Epic UI from classification rather than legacy subtype metadata", () => {
    const html = renderToStaticMarkup(
        React.createElement(PlanDetail, {
            plan: {
                planId: "legacy-type-id",
                planName: "Legacy type plan",
                title: "Legacy type plan",
                status: "draft",
                classification: "PLANNED_CHANGE",
                type: "epic",
                detailKind: "epic",
                summary: "Feature with legacy metadata",
                capabilities: { bodyEditing: true },
                body: "# Body",
                bodyJson: { type: "doc", content: [] },
                bodyHash: "hash",
            },
            url: "http://localhost/plans/legacy-type-id?token=secret",
            staticRender: true,
        }),
    );

    assertStringIncludes(html, "Feature with legacy metadata");
    assertEquals(html.includes("Epic progress"), false);
    assertEquals(html.includes("Child plans"), false);
});

test("Workspace detail SSR fallback renders visible empty Plan body state", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const empty = await plans.import({ name: "empty-detail", body: "" });
        const plan = await loadWorkspaceDetail(cwd, empty.id);
        const html = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan,
                url: `http://localhost/plans/${empty.id}?token=secret`,
                staticRender: true,
            }),
        );
        assertStringIncludes(html, "data-plannotator-plan-body");
        assertStringIncludes(html, 'data-plannotator-renderer="ssr-fallback"');
        assertStringIncludes(html, 'class="markdown-view"');
        assertStringIncludes(html, "No Plan body content.");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace body-save API preserves canonical metadata rejects stale writes and requires token", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const plan = await plans.write({
            name: "api",
            body: "# Original\n",
            settings: { summary: "Preserved definition" },
        });
        const directory = join(project.path, "plans", plan.name);
        const canonicalPath = join(directory, "body.md");
        const metadataPath = join(directory, `${plan.id}.json`);
        const beforeMetadata = JSON.parse(await fsReadFile(metadataPath, "utf8"));
        const loaded = await loadWorkspaceDetail(cwd, plan.id);
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();

        const rejected = await app(new Request(`http://localhost/api/plans/${plan.id}/body`, { method: "POST" }));
        assertEquals(rejected.status, 401);

        const invalid = await app(
            new Request(`http://localhost/api/plans/${plan.id}/body`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({ body: 1, expectedBodyHash: loaded.bodyHash }),
            }),
        );
        assertEquals(invalid.status, 400);

        const saved = await app(
            new Request(`http://localhost/api/plans/${plan.id}/body`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({
                    body: "# Saved\n",
                    expectedBodyHash: loaded.bodyHash,
                    expectedRevision: loaded.revision,
                }),
            }),
        );
        assertEquals(saved.status, 200);
        const savedBody = await saved.json();
        assertEquals(typeof savedBody.bodyHash, "string");
        assertEquals(savedBody.plan.revision === loaded.revision, false);
        const savedContent = await fsReadFile(canonicalPath);
        assertEquals(savedContent.toString("utf8"), "# Saved\n");
        const savedMetadata = await fsReadFile(metadataPath, "utf8");
        assertEquals(JSON.parse(savedMetadata), { ...beforeMetadata, title: "Saved" });

        const stale = await app(
            new Request(`http://localhost/api/plans/${plan.id}/body`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({
                    body: "# Stale revision\n",
                    expectedBodyHash: savedBody.bodyHash,
                    expectedRevision: loaded.revision,
                }),
            }),
        );
        assertEquals(stale.status, 409);
        assertStringIncludes((await stale.json()).error, "changed since you opened");
        assertEquals(await fsReadFile(canonicalPath), savedContent);
        assertEquals(await fsReadFile(metadataPath, "utf8"), savedMetadata);

        const staleHash = await app(
            new Request(`http://localhost/api/plans/${plan.id}/body`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({
                    body: "# Stale body\n",
                    expectedBodyHash: loaded.bodyHash,
                    expectedRevision: savedBody.plan.revision,
                }),
            }),
        );
        assertEquals(staleHash.status, 409);
        assertEquals((await staleHash.json()).bodyHash, savedBody.bodyHash);
        assertEquals(await fsReadFile(canonicalPath), savedContent);
        assertEquals(await fsReadFile(metadataPath, "utf8"), savedMetadata);

        const epicPlan = await plans.write({ name: "epic", body: "# Epic\n", type: "epic" });
        const epic = await loadWorkspaceDetail(cwd, epicPlan.id);
        const epicRejected = await app(
            new Request(`http://localhost/api/plans/${epicPlan.id}/body`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({
                    body: "# Edited Epic\n",
                    expectedBodyHash: epic.bodyHash,
                    expectedRevision: epic.revision,
                }),
            }),
        );
        assertEquals(epicRejected.status, 409);
        assertEquals((await plans.get(epicPlan.id)).body, epicPlan.body);
        assertEquals((await plans.get(epicPlan.id)).state.status, "draft");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace opens an imported Plan after its execution worktree is removed", async () => {
    const cwd = await importedPlanRepo.checkout();
    try {
        const project = await projects.open(cwd);
        const { plans } = openPlanStore(project);
        const plan = await plans.import({
            name: "imported",
            body: "# Imported requirements\n",
            sourceKey: "imported-from-review",
        });
        const worktree = await projectGit.prepareWorktree(project, plan.id, "main");
        const handler = createWorkspaceApp({ cwd, token: "secret" }).handler();
        const url = `http://localhost/api/plans/${plan.id}`;
        const headers = { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" };
        const before = await loadWorkspaceDetail(cwd, plan.id);
        assertStringIncludes(before.body, "Imported requirements");
        assertEquals(before.capabilities.bodyEditing, true);
        await git(cwd, ["worktree", "remove", worktree.path]);
        const save = await handler(
            new Request(`${url}/body`, {
                method: "POST",
                headers,
                body: JSON.stringify({
                    body: "# Browser edit\n",
                    expectedRevision: before.revision,
                    expectedBodyHash: before.bodyHash,
                }),
            }),
        );
        assertEquals(save.status, 200, await save.clone().text());
        assertEquals((await plans.get(plan.id)).body, "# Browser edit\n");
        const status = await git(cwd, [
            "status",
            "--porcelain",
            "--untracked-files=all",
            "--",
            ".",
            ":(exclude).wld/project.json",
        ]);
        assertEquals(status, "");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace Epic detail SSR-renders child Planned Changes by status", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const epic = await plans.write({
            name: "epic",
            type: "epic",
            body: "# Epic",
            settings: { summary: "Epic summary" },
        });
        const done = await plans.write({ name: "done", parentId: epic.id, body: "# Done" });
        const doneWriter = await plans.lock(done.id, "fixture");
        await plans.advance(doneWriter, { type: "user_verify", at: "2026-06-30T12:00:00.000Z", note: "Completed" });
        await plans.unlock(doneWriter);
        const child = await plans.write({
            name: "child",
            parentId: epic.id,
            body: "# Child",
            dependencies: [done.id],
            settings: { summary: "Child summary" },
        });
        await plans.approve(child.id, approvalHash(child.body));
        const held = await plans.write({
            name: "held",
            parentId: epic.id,
            body: "# Held",
            settings: { summary: "Held summary" },
        });
        const heldWriter = await plans.lock(held.id, "fixture");
        await plans.advance(heldWriter, {
            type: "set_status",
            status: "on_hold",
            at: "2026-01-04T00:00:00.000Z",
            reason: "child capacity pause",
        });
        await plans.unlock(heldWriter);
        const heldEpic = await plans.write({
            name: "held-epic",
            type: "epic",
            body: "# Held Epic",
            settings: { summary: "Held Epic summary" },
        });
        const epicWriter = await plans.lock(heldEpic.id, "fixture");
        await plans.advance(epicWriter, {
            type: "set_status",
            status: "on_hold",
            at: "2026-01-03T00:00:00.000Z",
            reason: "waiting for budget",
        });
        await plans.unlock(epicWriter);
        const board = await loadBoard(cwd);
        const boardHtml = renderToStaticMarkup(
            React.createElement(PlanBoard, {
                board,
                view: "active",
                url: "http://localhost/?token=secret",
                staticRender: true,
            }),
        );
        assertStringIncludes(boardHtml, "Epic summary");
        assertEquals(boardHtml.includes("Child summary"), false);

        const onHoldBoardHtml = renderToStaticMarkup(
            React.createElement(PlanBoard, {
                board,
                view: "onHold",
                url: "http://localhost/on-hold?token=secret",
                staticRender: true,
            }),
        );
        assertStringIncludes(onHoldBoardHtml, "held from draft; held at 2026-01-03T00:00:00.000Z");
        assertStringIncludes(onHoldBoardHtml, "reason: waiting for budget");

        const detailPlan = await loadWorkspaceDetail(cwd, epic.id);
        const detailHtml = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan: detailPlan,
                url: `http://localhost/plans/${epic.id}?token=secret`,
                staticRender: true,
            }),
        );
        assertStringIncludes(detailHtml, 'class="detail-title-row"');
        assertStringIncludes(detailHtml, "&lt; Back</a>");
        assertStringIncludes(detailHtml, 'class="detail-close-link"');
        assertStringIncludes(detailHtml, 'aria-label="Close plan detail"');
        assertStringIncludes(detailHtml, ">X</a>");
        assertEquals(detailHtml.includes('class="detail-sidebar-edit"'), false);
        assertEquals(detailHtml.includes("edit=body"), false);
        assertStringIncludes(detailHtml, "Approved");
        assertStringIncludes(detailHtml, "Child summary");
        assertStringIncludes(detailHtml, "Held summary");
        assertStringIncludes(
            detailHtml,
            "held from draft; held at 2026-01-04T00:00:00.000Z; reason: child capacity pause",
        );
        assertStringIncludes(detailHtml, "done: verified (user_verified)");
        assertEquals(detailHtml.includes("Front matter summary"), false);
        assertStringIncludes(detailHtml, "Metadata");
        assertStringIncludes(detailHtml, "Identity");
        assertStringIncludes(detailHtml, "Planning");
        assertEquals(detailHtml.includes("Epic completion"), false);
        assertEquals(detailHtml.includes("Additional metadata"), false);
        assertEquals(detailHtml.includes("Custom Risk"), false);

        const heldDetailPlan = await loadWorkspaceDetail(cwd, heldEpic.id);
        const heldDetailHtml = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan: heldDetailPlan,
                url: `http://localhost/plans/${heldEpic.id}?token=secret`,
                staticRender: true,
            }),
        );
        assertStringIncludes(heldDetailHtml, "Epic on hold from draft at 2026-01-03T00:00:00.000Z");
        assertStringIncludes(heldDetailHtml, "reason: waiting for budget");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});
