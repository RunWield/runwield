import { approvalHash, openPlanStore, planRevision } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { startActiveExecutionWorkflow } from "@runwield/workflow/execution-start";
import { defineCommittedGitFixture } from "../../test-support/git-test-fixture.ts";
import { mkdir, rename } from "node:fs/promises";
import { PLAN_UI_TOKEN_HEADER } from "@runwield/browser-review/server/request";

import type { WorkspaceLifecyclePayload } from "./routes/api/handlers.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp as fsMkdtemp, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";

import {
    applyWorkspaceLifecycleActionInMemory,
    loadBoard,
    loadWorkspaceDetail,
    runWorkspaceResumeCheck,
    serializePlanSummary,
    workspaceMetadata as _workspaceMetadata,
} from "./server/plan-adapter.ts";

import { blockedDropMessage, isAllowedDropTarget, parseAllowedTargetStatuses } from "./islands/PlanBoardDragDrop.tsx";

import {
    createCloseWithoutVerificationIntent,
    createMoveStatusIntent,
    createPutOnHoldIntent,
    lifecycleActionLabel,
} from "./islands/PlanLifecycleActions.tsx";

import { createWorkspaceApp } from "./server.ts";
import { withRuntimeCommandFixture } from "../cli/cmd/testing/runtime-command-fixture.ts";

import { git } from "./workspace-test-helpers.ts";

type WorkspacePlanCard = ReturnType<typeof serializePlanSummary>;
type WorkspaceRequestHandler = ReturnType<ReturnType<typeof createWorkspaceApp>["handler"]>;

interface LifecycleRequestFixture extends WorkspaceLifecyclePayload {
    holdReason?: string;
}

async function postLifecycle(
    app: WorkspaceRequestHandler,
    cwd: string,
    planId: string,
    payload: LifecycleRequestFixture,
) {
    const detail = await loadWorkspaceDetail(cwd, planId);
    return await app(
        new Request(`http://localhost/api/plans/${planId}/lifecycle-action`, {
            method: "POST",
            headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
            body: JSON.stringify({ ...payload, expectedRevision: detail.revision }),
        }),
    );
}

test("workspace lifecycle action metadata blocks protected status movement and exposes DnD seams", () => {
    const summary = serializePlanSummary({
        planId: "p1",
        planName: "plan",
        relativePath: "docs/plans/plan.md",
        attrs: { planId: "p1", status: "draft", classification: "PLANNED_CHANGE" },
    });
    assertEquals(summary.actions.allowedManualTargetStatuses.includes("verified"), false);
    assertEquals(summary.actions.allowedManualTargetStatuses.includes("failed"), false);
    assertEquals(summary.actions.canPutOnHold, true);
    assertEquals(createMoveStatusIntent({ planId: "p1", fromStatus: "draft", toStatus: "approved" }), {
        planId: "p1",
        fromStatus: "draft",
        action: "move_status",
        targetStatus: "approved",
    });
    assertEquals(lifecycleActionLabel(summary.actions, "put_on_hold"), summary.actions.metadata.put_on_hold.label);
    assertEquals(createPutOnHoldIntent({ planId: "p1", fromStatus: "draft", holdReason: "" }), {
        planId: "p1",
        fromStatus: "draft",
        action: "put_on_hold",
        holdReason: "",
    });
    assertEquals(createPutOnHoldIntent({ planId: "p1", fromStatus: "draft", holdReason: null }), null);
    assertEquals(createCloseWithoutVerificationIntent({ planId: "p1", fromStatus: "draft", reason: " manual " }), {
        planId: "p1",
        fromStatus: "draft",
        action: "close_without_verification",
        closedWithoutVerificationReason: "manual",
    });
    assertEquals(createCloseWithoutVerificationIntent({ planId: "p1", fromStatus: "draft", reason: "" }), null);

    const allowed = parseAllowedTargetStatuses("approved ready_for_work");
    assertEquals(
        isAllowedDropTarget({ fromStatus: "draft", targetStatus: "approved", allowedTargetStatuses: allowed }),
        true,
    );
    assertEquals(
        isAllowedDropTarget({ fromStatus: "draft", targetStatus: "draft", allowedTargetStatuses: allowed }),
        false,
    );
    assertEquals(
        isAllowedDropTarget({ fromStatus: "draft", targetStatus: "verified", allowedTargetStatuses: allowed }),
        false,
    );
    assertEquals(
        blockedDropMessage({ planName: "p1", targetStatus: "verified", allowedTargetStatuses: allowed }),
        "p1 cannot move to verified. Available columns: approved, ready_for_work.",
    );
});

test("Workspace Board reads saved drafts and ignores checkout Plan copies", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-lifecycle-board-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const draft = await plans.write({ name: "saved", body: "# Saved review" });
        await mkdir(join(cwd, "docs", "plans"), { recursive: true });
        await fsWriteFile(join(cwd, "docs", "plans", "extra.md"), "# Unrelated checkout copy");
        const board = await loadBoard(cwd);
        const column = board.screens.active.columns.find((item) => item.status === "draft");
        assertEquals(
            column?.cards.map((card: WorkspacePlanCard) => card.planId),
            [draft.id],
        );
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace dev lifecycle projection uses core transitions without mutating its source Plan", () => {
    const summary = serializePlanSummary({
        planId: "memory-plan-id",
        planName: "memory-plan",
        relativePath: "plans/memory-plan.md",
        attrs: { planId: "memory-plan-id", status: "draft", classification: "PLANNED_CHANGE" },
    });
    const held = applyWorkspaceLifecycleActionInMemory(summary, { action: "put_on_hold" });

    assertEquals(summary.status, "draft");
    assertEquals(held.plan.status, "on_hold");
    assertEquals(held.plan.attrs.status, "on_hold");
    assertEquals(held.message, "Plan put on hold.");
});

test("Workspace Plan document loads Plannotator viewer and published markdown editor", async () => {
    const documentSource = await fsReadFile(new URL("./react/WorkspacePlanDocument.tsx", import.meta.url), "utf8");
    const editorSource = await fsReadFile(new URL("./react/WorkspaceMarkdownEditor.tsx", import.meta.url), "utf8");

    assertStringIncludes(documentSource, "@plannotator/ui/components/RenderedMarkdown.tsx");
    assertStringIncludes(editorSource, "node_modules/@plannotator/markdown-editor/dist/index.js");
    assertEquals(editorSource.includes("markdown-editor-shim"), false);
});

test("ArtifactReadSurface keeps the React read surface to Contents, notices, document, and Close", async () => {
    const surfaceSource = await fsReadFile(
        new URL("../../packages/browser-review/react/ArtifactReadSurface.tsx", import.meta.url),
        "utf8",
    );
    const pageSource = await fsReadFile(new URL("./pages/review/plan.astro", import.meta.url), "utf8");
    const cssSource = await fsReadFile(
        new URL("../../packages/browser-review/react/plannotator.css", import.meta.url),
        "utf8",
    );

    assertStringIncludes(pageSource, 'payload.surface === "artifact-read"');
    assertStringIncludes(pageSource, '<ArtifactReadSurface payload={payload} client:only="react">');
    assertStringIncludes(surfaceSource, "data-artifact-kind={artifactKind}");
    assertStringIncludes(surfaceSource, "aria-label={`${artifactLabel} notices`}");
    assertStringIncludes(surfaceSource, "notices.map((notice) =>");
    assertStringIncludes(surfaceSource, "<p key={notice}>{notice}</p>");
    const componentsCssSource = await fsReadFile(
        new URL("../../packages/design-system/components.css", import.meta.url),
        "utf8",
    );

    assertStringIncludes(surfaceSource, 'className="rw-artifact-close-button rw-review-action-button"');
    assertStringIncludes(componentsCssSource, ".rw-review-action-button");
    assertStringIncludes(surfaceSource, 'activeTab="toc"');
    assertStringIncludes(surfaceSource, "showFilesTab={false}");
    assertStringIncludes(surfaceSource, "showVersionsTab={false}");
    assertStringIncludes(surfaceSource, "showArchiveTab={false}");
    assertStringIncludes(surfaceSource, "annotations={[]}");
    assertStringIncludes(surfaceSource, "<Viewer");
    assertStringIncludes(surfaceSource, "readOnly");
    assertStringIncludes(cssSource, '.rw-artifact-read-layout[data-sidebar-open="true"]');
    assertStringIncludes(cssSource, "@media (max-width: 980px)");
    assertStringIncludes(cssSource, ".rw-artifact-contents > aside");
    assertEquals(surfaceSource.includes("Feedback"), false);
    assertEquals(surfaceSource.includes("Approve"), false);
    assertEquals(surfaceSource.includes("WorkspaceMarkdownEditor"), false);
});

test("Workspace lifecycle API mutates through lifecycle events and blocks invalid actions", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "runwield-fixture-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const feature = await plans.write({ name: "feature", body: "# Feature" });
        const heldPlan = await plans.write({ name: "held", body: "# Held" });
        const holder = await plans.lock(heldPlan.id, "fixture");
        try {
            await plans.approve(heldPlan.id, approvalHash(heldPlan.body), holder);
            await plans.advance(holder, { type: "set_status", status: "ready_for_work" });
            await plans.advance(holder, { type: "set_status", status: "on_hold" });
        } finally {
            await plans.unlock(holder);
        }
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();
        const missingToken = await app(
            new Request(`http://localhost/api/plans/${feature.id}/lifecycle-action`, {
                method: "POST",
                body: JSON.stringify({ action: "move_status", targetStatus: "approved" }),
            }),
        );
        assertEquals(missingToken.status, 401);

        const invalid = await app(
            new Request(`http://localhost/api/plans/${feature.id}/lifecycle-action`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({ action: "move_status", targetStatus: "verified" }),
            }),
        );
        assertEquals(invalid.status, 409);

        const moved = await postLifecycle(app, cwd, feature.id, { action: "move_status", targetStatus: "approved" });
        assertEquals(moved.status, 409);
        const reviewed = await plans.approve(feature.id, approvalHash(feature.body));
        assertEquals(reviewed.state.status, "approved");

        const held = await postLifecycle(app, cwd, feature.id, { action: "put_on_hold", holdReason: "pause" });
        assertEquals(held.status, 200);
        let loaded = await loadWorkspaceDetail(cwd, feature.id);
        assertEquals(loaded.status, "on_hold");
        assertEquals(loaded.heldFromStatus, "approved");
        assertEquals(loaded.holdReason, "pause");

        const reset = await postLifecycle(app, cwd, feature.id, { action: "reset_to_draft" });
        assertEquals(reset.status, 200);
        loaded = await loadWorkspaceDetail(cwd, feature.id);
        assertEquals(loaded.status, "draft");
        assertEquals(loaded.heldFromStatus, "");

        const resumed = await postLifecycle(app, cwd, heldPlan.id, { action: "resume_from_hold" });
        assertEquals(resumed.status, 200);
        assertEquals((await loadWorkspaceDetail(cwd, heldPlan.id)).status, "ready_for_work");

        const blankClose = await app(
            new Request(`http://localhost/api/plans/${feature.id}/lifecycle-action`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({ action: "close_without_verification", closedWithoutVerificationReason: "  " }),
            }),
        );
        assertEquals(blankClose.status, 409);

        const closed = await postLifecycle(app, cwd, feature.id, {
            action: "close_without_verification",
            closedWithoutVerificationReason: "Verified manually in staging.",
        });
        assertEquals(closed.status, 200);
        loaded = await loadWorkspaceDetail(cwd, feature.id);
        assertEquals(loaded.status, "closed_without_verification");
        assertEquals(loaded.closedWithoutVerificationReason, "Verified manually in staging.");
        assertEquals(loaded.frontMatter.verifiedAt, undefined);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

test("Workspace persisted User Verification records attestation and triggers Work Record generation", async () => {
    await withRuntimeCommandFixture("workspace-user-verify-", async ({ projectRoot: cwd, setModelMessages }) => {
        const { plans, workRecords } = openPlanStore(await projects.open(cwd));
        const feature = await plans.write({ name: "feature", body: "# Feature" });
        setModelMessages([
            fauxAssistantMessage(
                fauxToolCall("work_record_completed", {
                    title: "User Verified Feature",
                    summary: "Generated after the real Workspace lifecycle transition.",
                }),
            ),
        ]);
        const app = createWorkspaceApp({
            cwd,
            token: "secret",
        }).handler();

        const blank = await app(
            new Request(`http://localhost/api/plans/${feature.id}/lifecycle-action`, {
                method: "POST",
                headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                body: JSON.stringify({ action: "user_verify", userVerificationNote: "  " }),
            }),
        );
        assertEquals(blank.status, 409);

        const response = await postLifecycle(app, cwd, feature.id, {
            action: "user_verify",
            userVerificationNote: "Checked in staging.",
        });
        assertEquals(response.status, 200);
        const payload = await response.json();
        assertStringIncludes(payload.message, "Plan marked User Verified.");
        assertStringIncludes(payload.message, "Work Record generated");
        const detail = await loadWorkspaceDetail(cwd, feature.id);
        assertEquals(detail.status, "user_verified");
        assertEquals(detail.userVerificationNote, "Checked in staging.");
        assertEquals(detail.frontMatter.verifiedAt, undefined);
        const records = await workRecords.list();
        assertEquals(records.length, 1);
        assertEquals(records[0].completionMode, "user_verified");
        assertEquals(detail.frontMatter.workRecord?.recordId, records[0].id);
    });
});

test("Workspace closure without verification leaves Work Records unchanged", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-close-"));
    try {
        const { plans, workRecords } = openPlanStore(await projects.open(cwd));
        const feature = await plans.write({ name: "feature", body: "# Feature" });
        const app = createWorkspaceApp({ cwd, token: "secret" }).handler();
        const response = await postLifecycle(app, cwd, feature.id, {
            action: "close_without_verification",
            closedWithoutVerificationReason: "Manual acceptance.",
        });
        assertEquals(response.status, 200);
        const detail = await loadWorkspaceDetail(cwd, feature.id);
        assertEquals(detail.status, "closed_without_verification");
        assertEquals(detail.closedWithoutVerificationReason, "Manual acceptance.");
        assertEquals(await workRecords.list(), []);
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});

const worktreeRepository = defineCommittedGitFixture({ "README.md": "# Worktree resume fixture\n" });

async function withHeldWorktree(run: (fixture: Awaited<ReturnType<typeof prepareHeldWorktree>>) => Promise<void>) {
    const cwd = await worktreeRepository.checkout();
    try {
        await run(await prepareHeldWorktree(cwd));
    } finally {
        await fsRm(cwd, { recursive: true, force: true });
    }
}

async function prepareHeldWorktree(cwd: string) {
    const project = await projects.open(cwd);
    const { plans } = openPlanStore(project);
    const plan = await plans.write({ name: "held", body: "# Held Plan" });
    await plans.approve(plan.id, approvalHash(plan.body));
    const active = await startActiveExecutionWorkflow({ project, planId: plan.id });
    const writer = active.writer!;
    await plans.unlock(writer);
    const worktree = (await projectGit.worktree(project, plan.id))!;
    const app = createWorkspaceApp({ cwd, token: "secret" }).handler();
    const response = await postLifecycle(app, cwd, plan.id, { action: "put_on_hold" });
    assertEquals(response.status, 200);
    return { cwd, worktree, app, plan, plans };
}

test("Workspace lifecycle API requires Resume Check confirmation when the held worktree changed", async () => {
    await withHeldWorktree(async ({ cwd, worktree, app, plan, plans }) => {
        await fsWriteFile(join(worktree.path, "README.md"), "# External work while on hold\n");
        const warned = await postLifecycle(app, cwd, plan.id, { action: "resume_from_hold" });
        assertEquals(warned.status, 409);
        assertStringIncludes(await warned.text(), "Confirm the current work");

        const accepted = await postLifecycle(app, cwd, plan.id, {
            action: "resume_from_hold",
            acceptResumeWarnings: true,
        });
        assertEquals(accepted.status, 200, await accepted.clone().text());
        assertEquals((await plans.get(plan.id)).state.status, "in_progress");
    });
});

test("Workspace Resume Check keeps the path private when the recorded worktree is missing", async () => {
    await withHeldWorktree(async ({ cwd, worktree, app, plan }) => {
        const moved = worktree.path + "-moved";
        await rename(worktree.path, moved);
        try {
            const result = await runWorkspaceResumeCheck(cwd, { planId: plan.id });
            assertEquals(result.ok, false);
            assertStringIncludes(result.message, "Recover the worktree");
            const response = await postLifecycle(app, cwd, plan.id, { action: "resume_from_hold" });
            assertEquals(response.status, 409);
            const body = await response.text();
            assertEquals(body.includes(cwd), false);
            assertEquals(body.includes(worktree.path), false);
        } finally {
            await rename(moved, worktree.path);
        }
    });
});

test("Workspace Resume Check blocks resume when the recorded worktree branch is detached", async () => {
    await withHeldWorktree(async ({ cwd, worktree, plan }) => {
        await git(worktree.path, ["checkout", "--detach"]);
        const result = await runWorkspaceResumeCheck(cwd, { planId: plan.id });
        assertEquals(result.ok, false);
        assertEquals(result.failures.length, 1);
    });
});

test("Workspace APIs return lock-aware 409 responses without mutating locked Plans", async () => {
    const cwd = await fsMkdtemp(join(tmpdir(), "workspace-plan-lock-"));
    try {
        const { plans } = openPlanStore(await projects.open(cwd));
        const plan = await plans.write({ name: "locked", body: "# Locked\n" });
        const loaded = await loadWorkspaceDetail(cwd, plan.id);
        const writer = await plans.lock(plan.id, "review in another Session");
        try {
            const app = createWorkspaceApp({ cwd, token: "secret" }).handler();
            const bodyEdit = await app(
                new Request(`http://localhost/api/plans/${plan.id}/body`, {
                    method: "POST",
                    headers: { [PLAN_UI_TOKEN_HEADER]: "secret", "content-type": "application/json" },
                    body: JSON.stringify({
                        body: "# Changed\n",
                        expectedBodyHash: loaded.bodyHash,
                        expectedRevision: loaded.revision,
                    }),
                }),
            );
            assertEquals(bodyEdit.status, 409);
            assertStringIncludes(await bodyEdit.text(), "review in another Session");
            const lifecycle = await postLifecycle(app, cwd, plan.id, {
                action: "put_on_hold",
            });
            assertEquals(lifecycle.status, 409);
            assertStringIncludes(await lifecycle.text(), "review in another Session");
            assertEquals(planRevision(await plans.get(plan.id)), planRevision(plan));
        } finally {
            await plans.unlock(writer);
        }
    } finally {
        await fsRm(cwd, { recursive: true });
    }
});
