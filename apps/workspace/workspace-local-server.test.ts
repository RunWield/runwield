import { PLAN_UI_TOKEN_HEADER } from "@runwield/browser-review/server/request";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import {
    planFixtureControllerPath,
    seedPlanController,
    seedPlanState,
    seedPlan,
} from "../../test-support/integration/plans/testing/plan-state-fixture.ts";
import {
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { archivePlan } from "@runwield/plans/testing/checkout-archive";

import { loadBoard, loadWorkspaceDetail, workspaceMetadata as _workspaceMetadata } from "./server/plan-adapter.ts";
import { PlanBoard } from "./components/Board.tsx";
import { PlanBoardToolbar } from "./components/PlanBoardToolbar.tsx";

import { PlanDetail } from "./components/PlanDetail.tsx";

import { createWorkspaceApp } from "./server.ts";
import { createWorkRecordMnemotecaFixture } from "../../test-support/integration/work-records/test-fixtures/mnemoteca-port.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";
import {
    importUnfinishedPlanFixture,
    withRetainedPlanFixture,
    withRetainedPlanReadFixture,
} from "../../test-support/integration/plans/testing/retained-plan-fixture.ts";
import { defineCommittedGitFixture, git } from "../../test-support/git-test-fixture.ts";

const importedPlanRepo = defineCommittedGitFixture({ "README.md": "Imported Plan repository\n" });

test("local Workspace catalogs browse retained Plans and keep fresh checkouts empty", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-local-catalog-"));
    try {
        assertEquals((await loadBoard(cwd)).plans, []);
        assertEquals(await fsReaddir(cwd), []);
        const plans = join(cwd, "docs", "plans");
        await fsMkdir(plans, { recursive: true });
        await fsWriteFile(
            join(plans, "retained.md"),
            "---\nplanId: retained-id\nclassification: PLANNED_CHANGE\nstatus: draft\n---\n# Retained Plan\n",
        );
        await withRetainedPlanReadFixture(cwd, async () => {
            const board = await loadBoard(cwd);
            assertEquals(
                board.plans.map(({ planId }) => planId),
                ["retained-id"],
            );
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace wrapper protects page routes and serves public assets without token", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await seedPlan(cwd, "workspace-card", "# Workspace Card\n\n## Context\n\nSSR card", {
            planId: "workspace-card-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            summary: "SSR card",
        });
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
            mnemotecaPort: createWorkRecordMnemotecaFixture(),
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
        await seedPlan(cwd, "workspace-card", "# Workspace Card\n\n## Context\n\nSSR card\n\nBody", {
            planId: "workspace-card-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            summary: "SSR card",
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
        assertStringIncludes(html, 'data-plan-search-card="workspace-card-id"');
        assertStringIncludes(html, 'href="/plans/workspace-card-id?token=secret&amp;q=workspace"');
        assertStringIncludes(html, "Draft");
        assertStringIncludes(html, "Ready for Work");
        assertStringIncludes(html, "workspace-card");
        assertStringIncludes(html, "SSR card");
        assertStringIncludes(html, 'class="complexity-label complexity-medium"');
        assertStringIncludes(html, 'data-plan-board="true"');
        assertStringIncludes(html, 'data-draggable-plan-card="true"');
        assertStringIncludes(html, 'draggable="true"');
        assertStringIncludes(html, 'data-allowed-target-statuses="approved ready_for_work"');
        assertStringIncludes(html, 'data-action-target-status="draft"');
        assertStringIncludes(html, "Drag this Plan Card to an allowed status column");
        assertEquals(html.includes("Move to Feedback"), false);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace page routes require Astro handler instead of static React fallback", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await seedPlan(cwd, "one", "# One\n", {
            planId: "duplicate-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            summary: "One",
        });
        await seedPlan(cwd, "two", "# Two\n", {
            planId: "second-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            summary: "Two",
        });
        const second = await checkoutPlanDocuments.open(cwd).load("two");
        const metadataPath = second!.path.replace(/context\.md$/, "plan.wld.json");
        const metadata = JSON.parse(await fsReadFile(metadataPath, "utf8"));
        metadata.planId = "duplicate-id";
        await fsWriteFile(metadataPath, JSON.stringify(metadata));
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
            mnemotecaPort: createWorkRecordMnemotecaFixture(),
        }).handler();
        const response = await app(new Request("http://localhost/?token=secret"));
        const body = await response.text();
        if (response.status === 503) {
            assertStringIncludes(body, "Workspace Astro build unavailable");
            assertEquals(body.includes("Duplicate planId"), false);
        } else {
            assertEquals(response.status, 200);
            assertStringIncludes(body, "Duplicate");
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace API and detail route return readable editable Plan body metadata", async () =>
    await withProcessGlobalTestLock(async () => {
        const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
        try {
            await seedPlan(cwd, "sibling-plan", "# Dependency\n");
            await seedPlan(cwd, "detail", "# Detail\n\nReadable body with [RunWield](https://runwield.dev)", {
                planId: "detail-id",
                status: "implemented",
                classification: "PLANNED_CHANGE",
                complexity: "HIGH",
                summary: "Detail summary",
                affectedPaths: ["apps/workspace/components/PlanDetail.tsx"],
                tickets: [{ url: "https://example.com/tickets/DETAIL-123" }, { url: "javascript:alert(1)" }],
                dependencies: ["sibling-plan"],
                implementedAt: "2026-06-30T10:00:00.000Z",
                executionBaselineTree: "tree-detail",
                worktreeId: "wt-detail",
                worktreePath: "/tmp/secret-worktree-path",
                worktreeBranch: "runwield/worktree/detail",
                worktreeStatus: "active",
                humanReviewMode: "ask",
                humanReviewDecision: "approved",
                humanReviewedAt: "2026-06-30T11:00:00.000Z",
                customPriority: "urgent",
            });
            await seedPlanState(cwd, "detail", {
                implementedAt: "2026-06-30T10:00:00.000Z",
                executionBaselineTree: "tree-detail",
                worktreeBranch: "runwield/worktree/detail",
                humanReviewMode: "ask",
                humanReviewDecision: "approved",
                humanReviewedAt: "2026-06-30T11:00:00.000Z",
            });
            const board = await loadBoard(cwd);
            assertEquals(board.plans.length, 2);

            const app = createWorkspaceApp({
                cwd,
                token: "secret",
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
            }).handler();
            const api = await app(
                new Request("http://localhost/api/plans/detail-id", {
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
            assertEquals(apiBody.plan.frontMatter.tickets, [
                { url: "https://example.com/tickets/DETAIL-123" },
                { url: "javascript:alert(1)" },
            ]);

            const plan = await loadWorkspaceDetail(cwd, "detail-id");
            const html = renderToStaticMarkup(
                React.createElement(PlanDetail, {
                    plan,
                    url: "http://localhost/plans/detail-id?token=secret",
                    staticRender: true,
                }),
            );
            assertStringIncludes(html, "Readable body");
            assertStringIncludes(html, "data-plannotator-plan-body");
            assertStringIncludes(html, "data-plannotator-plan-body-json");
            assertStringIncludes(html, "data-plannotator-plan-body-root");
            assertStringIncludes(html, "Readable body");
            assertStringIncludes(html, 'data-plan-id="detail-id"');
            assertStringIncludes(html, 'data-plannotator-renderer="ssr-fallback"');
            assertStringIncludes(html, 'class="markdown-view"');
            assertStringIncludes(html, 'class="complexity-label complexity-high"');
            assertStringIncludes(html, 'href="https://runwield.dev"');
            assertStringIncludes(html, ">RunWield</a>");
            assertStringIncludes(html, ">Put on hold</button>");
            assertStringIncludes(html, ">Mark as User Verified</button>");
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
            assertStringIncludes(html, "Ticket references");
            assertStringIncludes(html, 'href="https://example.com/tickets/DETAIL-123"');
            assertStringIncludes(html, 'target="_blank"');
            assertStringIncludes(html, 'rel="noreferrer noopener"');
            assertEquals(html.includes('href="javascript:alert(1)"'), false);
            assertEquals(html.includes("{&quot;url&quot;"), false);
            assertStringIncludes(html, "Hierarchy &amp; dependencies");
            assertStringIncludes(html, "Lifecycle");
            assertEquals(html.includes("Execution worktree"), false);
            assertStringIncludes(html, "Review");
            assertEquals(html.includes("Additional metadata"), false);
            assertStringIncludes(html, "Plan ID");
            assertStringIncludes(html, "detail-id");
            assertStringIncludes(html, "Affected paths");
            assertStringIncludes(html, "apps/workspace/components/PlanDetail.tsx");
            assertStringIncludes(html, "Depends on");
            assertStringIncludes(html, "sibling-plan");
            assertStringIncludes(html, "Implemented at");
            assertStringIncludes(html, "2026-06-30T10:00:00.000Z");
            assertEquals(html.includes("Execution baseline tree"), false);
            assertEquals(html.includes("runwield/worktree/detail"), false);
            assertStringIncludes(html, "Code review decision");
            assertStringIncludes(html, "approved");
            assertEquals(html.includes("Custom Priority"), false);
            assertEquals(html.includes("/tmp/secret-worktree-path"), false);
        } finally {
            await fsRm(cwd, { recursive: true });
        }
    }));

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
        await seedPlan(cwd, "empty-detail", "", {
            planId: "empty-detail-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            summary: "Empty body detail",
        });

        const plan = await loadWorkspaceDetail(cwd, "empty-detail-id");
        const html = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan,
                url: "http://localhost/plans/empty-detail-id?token=secret",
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

test("Workspace retained body saves preserve historical front matter and reject stale observations", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-retained-body-"));
    try {
        await withRetainedPlanFixture(cwd, async () => {
            const path = join(cwd, "docs/plans/retained.md");
            const frontMatter =
                "---\nplanId: retained-body-id\nstatus: draft\nvalidationCiAttempts: 4\n# Original note\n---\n";
            await fsMkdir(dirname(path), { recursive: true });
            await fsWriteFile(path, frontMatter + "# Original\n");
            const identity = { planName: "retained", planId: "retained-body-id" };
            await seedPlanController(cwd, identity, { validationCiAttempts: 4 });
            const controllerPath = planFixtureControllerPath(cwd, identity);
            const controllerBytes = await fsReadFile(controllerPath);
            const before = await checkoutPlanDocuments.open(cwd).bodyById(identity.planId);
            const app = createWorkspaceApp({
                cwd,
                token: "secret",
                mnemotecaPort: createWorkRecordMnemotecaFixture(),
            }).handler();
            const save = (body: string, expectedBodyHash: string, expectedRevision: string) =>
                app(
                    new Request("http://localhost/api/plans/retained-body-id/body", {
                        method: "POST",
                        headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                        body: JSON.stringify({
                            body,
                            expectedBodyHash,
                            expectedRevision,
                        }),
                    }),
                );
            const saved = await save("# Saved\n", before.bodyHash, before.revision);
            assertEquals(saved.status, 200);
            const savedBytes = Buffer.from(frontMatter + "# Saved\n");
            const assertUnchanged = async () => {
                assertEquals(await fsReadFile(path), savedBytes);
                assertEquals(await fsReadFile(controllerPath), controllerBytes);
            };
            await assertUnchanged();
            const latest = await checkoutPlanDocuments.open(cwd).bodyById(identity.planId);
            assertEquals(latest.revision === before.revision, false);
            assertEquals(latest.bodyHash === before.bodyHash, false);

            assertEquals((await save("# Stale revision\n", latest.bodyHash, before.revision)).status, 409);
            await assertUnchanged();
            assertEquals((await save("# Stale hash\n", before.bodyHash, latest.revision)).status, 409);
            await assertUnchanged();
        });
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace body-save API preserves canonical metadata rejects stale writes and requires token", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        const canonicalPath = await seedPlan(cwd, "api", "# Original\n", {
            planId: "api-id",
            summary: "Preserved definition",
        });
        const metadataPath = canonicalPath.replace(/context\.md$/, "plan.wld.json");
        const beforeMetadata = await fsReadFile(metadataPath);
        const loaded = await checkoutPlanDocuments.open(cwd).bodyById("api-id");
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
            mnemotecaPort: createWorkRecordMnemotecaFixture(),
        }).handler();

        const rejected = await app(new Request("http://localhost/api/plans/api-id/body", { method: "POST" }));
        assertEquals(rejected.status, 401);

        const invalid = await app(
            new Request("http://localhost/api/plans/api-id/body", {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({ body: 1, expectedBodyHash: loaded.bodyHash }),
            }),
        );
        assertEquals(invalid.status, 400);

        const saved = await app(
            new Request("http://localhost/api/plans/api-id/body", {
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
        assertEquals(await fsReadFile(metadataPath), beforeMetadata);

        const stale = await app(
            new Request("http://localhost/api/plans/api-id/body", {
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
        assertStringIncludes((await stale.json()).error, "changed on disk");
        assertEquals(await fsReadFile(canonicalPath), savedContent);
        assertEquals(await fsReadFile(metadataPath), beforeMetadata);

        const staleHash = await app(
            new Request("http://localhost/api/plans/api-id/body", {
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
        assertEquals(await fsReadFile(metadataPath), beforeMetadata);

        await seedPlan(cwd, "epic", "# Epic\n", {
            planId: "epic-id",
            classification: "PROJECT",
            status: "draft",
        });
        const epic = await loadWorkspaceDetail(cwd, "epic-id");
        const epicRejected = await app(
            new Request("http://localhost/api/plans/epic-id/body", {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({
                    body: "# Edited Epic\n",
                    expectedBodyHash: epic.bodyHash,
                    expectedRevision: epic.revision,
                }),
            }),
        );
        assertEquals(epicRejected.status, 200);
        assertEquals((await checkoutPlanDocuments.open(cwd).load("epic"))?.markdown, "# Edited Epic\n");
        assertEquals((await checkoutPlanDocuments.open(cwd).load("epic"))?.attrs.status, "draft");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace opens and saves an unfinished imported Plan in the original checkout", async () => {
    const cwd = await importedPlanRepo.checkout();
    try {
        const { planId, checkoutPath, packagePath } = await importUnfinishedPlanFixture(cwd, "legacy");
        const packageBodyPath = packagePath.replace(/plan\.wld\.json$/, "context.md");
        const packageBefore = await Promise.all([fsReadFile(packagePath, "utf8"), fsReadFile(packageBodyPath, "utf8")]);
        const original = await fsReadFile(checkoutPath, "utf8");
        const handler = createWorkspaceApp({
            cwd,
            token: "secret",
            mnemotecaPort: createWorkRecordMnemotecaFixture(),
        }).handler();
        const url = `http://localhost/api/plans/${planId}`;
        const headers = { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" };
        const load = async () => {
            const response = await handler(new Request(url, { headers }));
            assertEquals(response.status, 200, await response.clone().text());
            const payload: { plan: Awaited<ReturnType<typeof loadWorkspaceDetail>> } = await response.json();
            return payload.plan;
        };
        const save = (body: string, observed: Awaited<ReturnType<typeof loadWorkspaceDetail>>) =>
            handler(
                new Request(`${url}/body`, {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                        body,
                        expectedRevision: observed.revision,
                        expectedBodyHash: observed.bodyHash,
                    }),
                }),
            );
        const loaded = await load();
        assertStringIncludes(loaded.body, "Use the retained checkout requirements.");
        assertEquals(loaded.capabilities.bodyEditing, true);

        const body = "# Browser edit\n";
        const saved = await save(body, loaded);
        assertEquals(saved.status, 200, await saved.clone().text());
        const updated = await load();
        assertEquals(updated.body, body);
        assertEquals(updated.status, loaded.status);
        assertEquals(await fsReadFile(checkoutPath, "utf8"), original.replace(loaded.body, body));
        assertEquals((await save("# Stale browser edit\n", loaded)).status, 409);

        const worktree = dirname(dirname(dirname(checkoutPath)));
        await git(worktree, ["add", "docs/plans/legacy.md"]);
        await git(worktree, ["commit", "-m", "Save retained Plan in Git"]);
        await git(cwd, ["worktree", "remove", worktree]);
        const snapshot = await load();
        assertEquals(snapshot.body, body);
        assertEquals(snapshot.capabilities.bodyEditing, false);
        const snapshotWrite = await save("# Replacement\n", snapshot);
        assertEquals(snapshotWrite.status, 409, await snapshotWrite.clone().text());
        assertEquals((await load()).body, body);
        assertEquals(
            await Promise.all([fsReadFile(packagePath, "utf8"), fsReadFile(packageBodyPath, "utf8")]),
            packageBefore,
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace Epic detail SSR-renders child Planned Changes by status", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "portable-fixture-"));
    try {
        await seedPlan(cwd, "epic", "# Epic\n\n## Context\n\nEpic summary\n\nEpic body", {
            planId: "epic-id",
            status: "draft",
            classification: "PROJECT",
            summary: "Epic summary",
            epicCompletionMode: "done_enough",
            epicDoneEnoughAt: "2026-06-30T12:00:00.000Z",
            epicDoneEnoughSummary: "Shipped enough",
            customRisk: false,
        });
        await seedPlan(cwd, "epic/done", "# Done\n\n## Context\n\nDone summary", {
            planId: "done-id",
            status: "verified",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            summary: "Done summary",
        });
        await seedPlan(cwd, "epic/missing-child", "# Archived dependency\n", { parentPlan: "epic" });
        await seedPlan(cwd, "epic/child", "# Child\n\n## Context\n\nChild summary\n\nChild body", {
            planId: "child-id",
            status: "in_progress",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            summary: "Child summary",
            dependencies: ["done", "missing-child"],
        });
        await seedPlan(cwd, "epic/held", "# Held\n\n## Context\n\nHeld summary", {
            planId: "held-id",
            status: "on_hold",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            summary: "Held summary",
            heldFromStatus: "ready_for_work",
            heldAt: "2026-01-04T00:00:00.000Z",
            holdReason: "child capacity pause",
        });
        await seedPlan(cwd, "epic/failed", "# Failed\n\n## Context\n\nFailed summary", {
            planId: "failed-id",
            status: "failed",
            classification: "PLANNED_CHANGE",
            parentPlan: "epic",
            summary: "Failed summary",
        });
        await archivePlan(cwd, "epic/missing-child", { force: true });
        await seedPlan(cwd, "missing", "# Archived parent\n", { classification: "PROJECT" });
        await seedPlan(cwd, "missing/orphan", "# Orphan\n\n## Context\n\nOrphan summary", {
            planId: "orphan-id",
            status: "draft",
            classification: "PLANNED_CHANGE",
            parentPlan: "missing",
            summary: "Orphan summary",
        });
        await archivePlan(cwd, "missing", { force: true });
        await seedPlan(cwd, "held-epic", "# Held Epic\n\n## Context\n\nHeld Epic summary", {
            planId: "held-epic-id",
            status: "on_hold",
            classification: "PROJECT",
            summary: "Held Epic summary",
            heldFromStatus: "in_progress",
            heldAt: "2026-01-03T00:00:00.000Z",
            holdReason: "waiting for budget",
        });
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
        assertStringIncludes(boardHtml, "Orphan summary");
        assertStringIncludes(boardHtml, "Missing parent Epic");
        assertEquals(boardHtml.includes("Child summary"), false);

        const onHoldBoardHtml = renderToStaticMarkup(
            React.createElement(PlanBoard, {
                board,
                view: "onHold",
                url: "http://localhost/on-hold?token=secret",
                staticRender: true,
            }),
        );
        assertStringIncludes(onHoldBoardHtml, "held from in_progress; held at 2026-01-03T00:00:00.000Z");
        assertStringIncludes(onHoldBoardHtml, "reason: waiting for budget");

        const detailPlan = await loadWorkspaceDetail(cwd, "epic-id");
        const detailHtml = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan: detailPlan,
                url: "http://localhost/plans/epic-id?token=secret",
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
        assertStringIncludes(detailHtml, "Done enough");
        assertStringIncludes(detailHtml, "In Progress");
        assertStringIncludes(detailHtml, "Child summary");
        assertStringIncludes(detailHtml, "Failed summary");
        assertStringIncludes(detailHtml, "Held summary");
        assertStringIncludes(
            detailHtml,
            "held from ready_for_work; held at 2026-01-04T00:00:00.000Z; reason: child capacity pause",
        );
        assertStringIncludes(detailHtml, "done: verified");
        assertStringIncludes(detailHtml, "missing-child: missing");
        assertStringIncludes(detailHtml, "missing dependencies");
        assertEquals(detailHtml.includes("Front matter summary"), false);
        assertStringIncludes(detailHtml, "Metadata");
        assertStringIncludes(detailHtml, "Identity");
        assertStringIncludes(detailHtml, "Planning");
        assertStringIncludes(detailHtml, "Epic completion");
        assertStringIncludes(detailHtml, "Epic completion mode");
        assertStringIncludes(detailHtml, "done_enough");
        assertStringIncludes(detailHtml, "Epic done enough at");
        assertStringIncludes(detailHtml, "2026-06-30T12:00:00.000Z");
        assertEquals(detailHtml.includes("Additional metadata"), false);
        assertEquals(detailHtml.includes("Custom Risk"), false);

        const heldDetailPlan = await loadWorkspaceDetail(cwd, "held-epic-id");
        const heldDetailHtml = renderToStaticMarkup(
            React.createElement(PlanDetail, {
                plan: heldDetailPlan,
                url: "http://localhost/plans/held-epic-id?token=secret",
                staticRender: true,
            }),
        );
        assertStringIncludes(heldDetailHtml, "Epic on hold from in_progress at 2026-01-03T00:00:00.000Z");
        assertStringIncludes(heldDetailHtml, "reason: waiting for budget");
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});
