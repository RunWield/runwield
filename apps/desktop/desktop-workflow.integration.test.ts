import { deepEqual, equal, match, ok } from "node:assert/strict";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { approvalHash, openPlanStore, planRevision, type Plan } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { makeSessionProcessFixture, waitForSession } from "../../test-support/desktop/session-process-fixture.ts";
import { launchDesktop } from "./testing/desktop-fixture.ts";

const timeout = { timeout: 55000 };
type Desktop = Awaited<ReturnType<typeof launchDesktop>>;
const question = { question: { type: "text" as const, prompt: "What should we change?", allowEmpty: false } };

async function withDesktop(check: (state: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
    const fixture = await makeSessionProcessFixture();
    let desktop: Desktop | undefined;
    try {
        await check(
            await setup(fixture, async (sourceCliPath = fixture.sourceCliPath) => {
                desktop = await launchDesktop({ ...fixture, sourceCliPath });
                return desktop;
            }),
        );
    } finally {
        try {
            await desktop?.close();
        } finally {
            await fixture.cleanup();
        }
    }
}

async function setup(
    fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>,
    launch: (sourceCliPath?: string) => Promise<Desktop>,
) {
    const project = await projects.open(fixture.project);
    const { plans } = openPlanStore(project);
    return { fixture, project, plans, launch };
}

async function showPlans(page: Desktop["page"]) {
    await page.getByRole("button", { name: "Projects", exact: true }).click();
    await page.locator(".project-list").getByRole("button", { name: "Plans", exact: true }).click();
}

async function openPlan(page: Desktop["page"], plan: Plan) {
    await page.getByRole("button", { name: `Open ${plan.name} details` }).click();
    await page.getByRole("region", { name: "Plan documents" }).waitFor();
}

async function receipts(path: string) {
    try {
        return (await readdir(join(path, "plan-action-receipts"))).sort();
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
        throw error;
    }
}

test("WS-PLAN-1: desktop Plan Home shows draft actions and live decisions first", timeout, async () => {
    await withDesktop(async ({ fixture, plans, launch }) => {
        const draft = await plans.write({ name: "idle-action", body: "# Draft actions", type: "epic" });
        const finished = await plans.write({ name: "finished-action", body: "# Finished Plan" });
        const writer = await plans.lock(finished.id, "fixture");
        await plans.approve(finished.id, approvalHash(finished.body), writer);
        await plans.advance(writer, { type: "user_verify", at: "2026-12-22T12:00:00Z", note: "Checked by the user" });
        await plans.unlock(writer);
        const { page } = await launch();
        await showPlans(page);
        await openPlan(page, draft);
        const workflow = page.getByRole("complementary", { name: "Plan workflow" });
        await workflow.getByRole("button", { name: "Resume planning", exact: true }).waitFor();
        await workflow.getByText("Start a conversation with Architect about the draft.", { exact: true }).waitFor();
        await workflow.getByRole("button", { name: "Review Plan", exact: true }).waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        await page.getByRole("tab", { name: "Closed", exact: true }).click();
        await openPlan(page, finished);
        const loaded = page.locator('aside[aria-label="Plan workflow"][aria-busy="false"]');
        await loaded.getByText("Status: User Verified", { exact: true }).waitFor();
        equal(await loaded.getByText(/Plan progress could not be refreshed/).count(), 0);
        equal(await workflow.getByRole("region", { name: "Workflow action" }).count(), 0);
        equal(await workflow.getByRole("region", { name: "Plan lifecycle actions" }).count(), 0);
        await page.getByRole("button", { name: "Back to Plans" }).click();
        await page.getByRole("tab", { name: "Plan Board", exact: true }).click();

        const runtime = fixture.launch(true);
        const registration = await runtime.client.registerProject({ root: fixture.project });
        ok(registration.status === "ok");
        const { context } = await runtime.client.readProject({ projectId: registration.project.projectId });
        fixture.provider.enqueue(question);
        const started = await runtime.client.workflowRequest("act", {
            context,
            planId: draft.id,
            expectedRevision: planRevision(draft),
            requestId: "plan-question",
            action: "resume_planning",
        });
        ok(started.kind === "session", JSON.stringify(started));
        await waitForSession(() => fixture.provider.requests.length === 1);
        await openPlan(page, draft);
        await workflow.getByRole("button", { name: "Answer agent", exact: true }).waitFor({ timeout: 12000 });
        await workflow
            .getByRole("list", { name: "Workflow stages" })
            .getByText("The agent needs your answer in the Session before continuing.", { exact: true })
            .waitFor();
        equal(await workflow.getByRole("button", { name: "Resume planning", exact: true }).count(), 0);
        await workflow.getByRole("button", { name: "Answer agent", exact: true }).click();
        await page.getByText(question.question.prompt, { exact: true }).waitFor();
        equal(await page.locator(".session-surface-detail").getAttribute("data-session-id"), started.sessionId);
    });
});

test("desktop workflow actions stay in the same window", timeout, async () => {
    await withDesktop(async ({ fixture, project, plans, launch }) => {
        const draft = await plans.write({ name: "plan-first", body: "# Resume draft" });
        const change = await plans.write({
            name: "run-in-window",
            body: "# Run inside this window",
            settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
        });
        await plans.approve(change.id, approvalHash(change.body));
        const life = await plans.write({ name: "hold-in-window", body: "# Hold inside this window" });
        await plans.approve(life.id, approvalHash(life.body));
        const tree = await projectGit.prepareWorktree(project, life.id, "main");
        const close = await plans.write({ name: "close-in-window", body: "# Close inside this window" });
        const { application, page, errors } = await launch();
        const loopback: string[] = [];
        page.on("request", (request) => {
            if (/^https?:\/\/(?:127\.0\.0\.1|localhost)[:/]/.test(request.url())) loopback.push(request.url());
        });
        await page.evaluate(() => {
            const attempts = { prompt: 0 };
            Object.assign(globalThis, { workflowAttempts: attempts });
            globalThis.prompt = () => {
                attempts.prompt++;
                throw new Error("Unexpected window.prompt");
            };
        });
        await application.evaluate(({ app, ipcMain, shell }) => {
            const attempts = { windows: 0, links: 0, external: 0 };
            Object.assign(globalThis, { workflowAttempts: attempts });
            app.on("browser-window-created", () => attempts.windows++);
            ipcMain.removeHandler("desktop:open-link");
            ipcMain.handle("desktop:open-link", () => {
                attempts.links++;
                throw new Error("Unexpected desktop:open-link");
            });
            shell.openExternal = () => {
                attempts.external++;
                return Promise.reject(new Error("Unexpected shell.openExternal"));
            };
        });
        const workflow = page.getByRole("complementary", { name: "Plan workflow" });
        await showPlans(page);
        await openPlan(page, draft);
        fixture.provider.enqueue({ text: "Planning stays in the window." });
        await workflow.getByRole("button", { name: "Resume planning", exact: true }).click();
        await page
            .getByRole("region", { name: "Conversation" })
            .getByText("Planning stays in the window.", { exact: true })
            .first()
            .waitFor();
        ok(await page.locator(".session-surface-detail").getAttribute("data-session-id"));
        await showPlans(page);
        await openPlan(page, change);
        await workflow.getByRole("button", { name: "Review Plan", exact: true }).click();
        const review = page.getByRole("region", { name: "Plan Review window" });
        await review.getByRole("heading", { name: "Run inside this window", exact: true }).first().waitFor();
        fixture.provider.enqueue({ text: "Execution stays in the window.", hold: true });
        await review.getByRole("button", { name: /Approve & Run/ }).click();
        await review.waitFor({ state: "hidden" });
        await page
            .getByRole("region", { name: "Conversation" })
            .getByText("Execution stays in the window.", { exact: true })
            .first()
            .waitFor();
        await showPlans(page);
        await openPlan(page, change);
        await workflow.locator('[aria-current="step"]').getByText("Execution", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        const lifecycle = page.getByRole("region", { name: "Plan lifecycle actions" });
        await openPlan(page, life);
        const before = await receipts(project.path);
        for (const action of ["Put on hold", "Mark as User Verified", "Close without verification"]) {
            await lifecycle.getByRole("button", { name: action, exact: true }).click();
            await page
                .getByRole("dialog", { name: action })
                .getByRole("button", { name: "Cancel", exact: true })
                .click();
        }
        deepEqual(await receipts(project.path), before);
        equal((await plans.readById(life.id)).state.status, "approved");
        await lifecycle.getByRole("button", { name: "Put on hold", exact: true }).click();
        const hold = page.getByRole("dialog", { name: "Put on hold" });
        await hold.getByLabel("Reason (optional)").fill("Wait for the worktree check");
        await hold.getByRole("button", { name: "Confirm", exact: true }).click();
        await page.getByText("Status: On Hold", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        equal(await page.getByRole("tab", { name: "On Hold", exact: true }).getAttribute("aria-selected"), "true");
        await openPlan(page, life);
        await writeFile(join(tree.path, "changed.txt"), "Changed while held.");
        await lifecycle.getByRole("button", { name: "Resume from hold", exact: true }).click();
        const resume = page.getByRole("dialog", { name: "Resume from hold" });
        const held = await receipts(project.path);
        await resume.getByRole("button", { name: "Cancel", exact: true }).click();
        deepEqual(await receipts(project.path), held);
        await lifecycle.getByRole("button", { name: "Resume from hold", exact: true }).click();
        await resume.getByRole("button", { name: "Confirm", exact: true }).click();
        const warning = page.getByRole("dialog", { name: "Confirm Resume Check warnings" });
        await warning.getByText(/worktree may have changed/).waitFor();
        await warning.locator("button:focus", { hasText: "Cancel" }).waitFor();
        await page.keyboard.press("Tab");
        await warning.locator("button:focus", { hasText: "Confirm" }).waitFor();
        const warned = await receipts(project.path);
        await warning.getByRole("button", { name: "Cancel", exact: true }).click();
        deepEqual(await receipts(project.path), warned);
        equal((await plans.readById(life.id)).state.status, "on_hold");
        await lifecycle.getByRole("button", { name: "Resume from hold", exact: true }).click();
        await resume.getByRole("button", { name: "Confirm", exact: true }).click();
        await warning.getByRole("button", { name: "Confirm", exact: true }).click();
        await page.getByText("Status: Approved", { exact: true }).waitFor();
        await lifecycle.getByRole("button", { name: "Mark as User Verified", exact: true }).click();
        const verify = page.getByRole("dialog", { name: "Mark as User Verified" });
        equal(await verify.getByRole("button", { name: "Confirm", exact: true }).isEnabled(), false);
        await verify.getByLabel("Verification note (required)").fill("Checked in desktop");
        await verify.getByRole("button", { name: "Confirm", exact: true }).click();
        await page.getByText("Status: User Verified", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        await page.getByRole("tab", { name: "Plan Board", exact: true }).click();
        await openPlan(page, close);
        await lifecycle.getByRole("button", { name: "Close without verification", exact: true }).click();
        const closeDialog = page.getByRole("dialog", { name: "Close without verification" });
        await closeDialog.getByLabel("Reason (required)").fill("No longer needed");
        await closeDialog.getByRole("button", { name: "Confirm", exact: true }).click();
        await page.getByText("Status: Closed without Verification", { exact: true }).waitFor();
        equal(application.windows().length, 1);
        deepEqual(await application.evaluate(() => Reflect.get(globalThis, "workflowAttempts")), {
            windows: 0,
            links: 0,
            external: 0,
        });
        deepEqual(await page.evaluate(() => Reflect.get(globalThis, "workflowAttempts")), { prompt: 0 });
        equal(page.frames().length, 1);
        equal(page.url(), "runwield://app/");
        deepEqual(loopback, []);
        deepEqual(errors, []);

        const preload = join(fixture.home, "foreign-workflow.cjs");
        await writeFile(
            preload,
            'const { contextBridge, ipcRenderer } = require("electron"); contextBridge.exposeInMainWorld("workflowProbe", (payload) => ipcRenderer.invoke("desktop:workflow:act", payload));',
        );
        const message = await application.evaluate(
            async ({ BrowserWindow }, { preload, planId }) => {
                const outsider = new BrowserWindow({
                    show: false,
                    webPreferences: { preload, sandbox: true, contextIsolation: true },
                });
                try {
                    await outsider.loadURL("data:text/html,<title>Foreign frame</title>");
                    return await outsider.webContents.executeJavaScript(
                        `window.workflowProbe({planId:${JSON.stringify(planId)}}).then(() => 'forwarded', (error) => error.message)`,
                    );
                } finally {
                    outsider.destroy();
                }
            },
            { preload, planId: close.id },
        );
        match(message, /Untrusted desktop/);
    });
});

test("WS-PLAN-4: desktop keeps Plan reads and child navigation without Workflow v1", timeout, async () => {
    await withDesktop(async ({ fixture, plans, launch }) => {
        const plan = await plans.write({ name: "older-workflow", body: "# Older runtime Plan", type: "epic" });
        await plans.write({ name: "older-child", body: "# Older child Plan", parentId: plan.id });
        const reviewDraft = await plans.write({ name: "older-review", body: "# Review on an older runtime" });
        const proxy = join(fixture.home, "older-workflow.ts");
        await writeFile(
            proxy,
            `import { createInterface } from 'node:readline';
const child = Bun.spawn([process.execPath, ${JSON.stringify(fixture.sourceCliPath)}, 'acp'], { stdin: 'pipe', stdout: 'inherit', stderr: 'inherit' });
for await (const line of createInterface({ input: process.stdin })) {
    const request = JSON.parse(line);
    if (request.method === 'initialize') delete request.params.clientCapabilities._meta['dev.runwield/workspace'].workflow;
    child.stdin.write(JSON.stringify(request) + '\\n');
    child.stdin.flush();
}
child.stdin.end();
process.exitCode = await child.exited;
`,
        );
        const { page } = await launch(proxy);
        await showPlans(page);
        await openPlan(page, plan);
        await page.getByRole("heading", { name: "Older runtime Plan", exact: true }).first().waitFor();
        const workflow = page.getByRole("complementary", { name: "Plan workflow" });
        await workflow.getByText("Workflow actions need a newer runtime", { exact: true }).waitFor();
        equal(await workflow.getByRole("button").count(), 0);
        await page.getByRole("button", { name: "Open a child Plan", exact: true }).click();
        await page.getByRole("list", { name: "Child Plans" }).getByRole("button", { name: "Older child Plan" }).click();
        await page.getByRole("heading", { name: "Older child Plan", exact: true }).first().waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        await openPlan(page, reviewDraft);
        await page.getByRole("button", { name: "Review Plan", exact: true }).click();
        await page.getByRole("region", { name: "Plan Review window" }).waitFor();
    });
});

for (const waitingForTakeover of [false, true]) {
    test(
        `native Quit asks before stopping ${waitingForTakeover ? "a pending takeover" : "an unbound Plan Review"}`,
        timeout,
        async () => {
            await withDesktop(async ({ plans, launch }) => {
                const plan = await plans.write({ name: "quit-review", body: "# Review before quitting" });
                await plans.approve(plan.id, approvalHash(plan.body));
                const writer = waitingForTakeover ? await plans.lock(plan.id, "previous writer") : undefined;
                try {
                    const { application, page } = await launch();
                    await showPlans(page);
                    await openPlan(page, plan);
                    const workflow = page.getByRole("complementary", { name: "Plan workflow" });
                    await workflow.getByRole("button", { name: "Review Plan", exact: true }).click();
                    const waiting = waitingForTakeover
                        ? workflow.getByRole("button", { name: "Answer agent", exact: true })
                        : page
                              .getByRole("region", { name: "Plan Review window" })
                              .getByRole("heading", { name: "Review before quitting", exact: true })
                              .first();
                    await waiting.waitFor();
                    equal(await page.locator(".session-surface-detail").getAttribute("data-session-id"), "");
                    await application.evaluate(({ app, dialog }) => {
                        dialog.showMessageBox = (first, second?) => {
                            const options = second || first;
                            const buttons =
                                typeof options === "object" && options !== null && "buttons" in options
                                    ? options.buttons
                                    : [];
                            Object.assign(process, { quitButtons: buttons });
                            return Promise.resolve({ response: 0, checkboxChecked: false });
                        };
                        app.quit();
                    });
                    let buttons: string[] | undefined;
                    for (let attempt = 0; attempt < 100 && !buttons; attempt++) {
                        buttons = await application.evaluate(() => Reflect.get(process, "quitButtons"));
                        if (!buttons) await new Promise((resolve) => setTimeout(resolve, 20));
                    }
                    deepEqual(buttons, ["Stay open", "Stop and quit"]);
                    await waiting.waitFor();
                    equal((await plans.readById(plan.id)).state.status, "approved");
                    const closed = application.waitForEvent("close");
                    await application.evaluate(({ app, dialog }) => {
                        dialog.showMessageBox = () => Promise.resolve({ response: 1, checkboxChecked: false });
                        app.quit();
                    });
                    await closed;
                } finally {
                    if (writer) await plans.unlock(writer);
                }
            });
        },
    );
}

test("WS-DESKTOP-9: a lost hold reply leaves a refresh notice after progress removes the dialog", timeout, async () => {
    await withDesktop(async ({ fixture, plans, launch }) => {
        const draft = await plans.write({ name: "unknown-hold", body: "# Hold with a lost reply" });
        const plan = await plans.approve(draft.id, approvalHash(draft.body));
        const proxy = join(fixture.home, "drop-hold-reply.ts");
        const release = join(fixture.home, "release-hold-reply");
        await writeFile(
            proxy,
            `import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
const child = Bun.spawn([process.execPath, ${JSON.stringify(fixture.sourceCliPath)}, 'acp'], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
const prefix = '_dev.runwield/workspace/workflow/';
const calls = new Map();
const forward = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
async function loseReply(frame) {
    while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(20);
    forward({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'Reply lost' } });
}
const output = (async () => {
    for await (const line of createInterface({ input: Readable.fromWeb(child.stdout) })) {
        const frame = JSON.parse(line);
        const method = !frame.method && calls.get(frame.id);
        if (method === 'act' && frame.result?.kind === 'progress') void loseReply(frame);
        else if (method === 'resolveAction') forward({ ...frame, result: { kind: 'unknown' } });
        else forward(frame);
    }
})();
for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.method?.startsWith(prefix)) calls.set(frame.id, frame.method.slice(prefix.length));
    child.stdin.write(line + '\\n');
    child.stdin.flush();
}
child.stdin.end();
await output;
process.exitCode = await child.exited;
`,
        );
        const { application, page } = await launch(proxy);
        await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
        try {
            await showPlans(page);
            await openPlan(page, plan);
            await page.getByRole("button", { name: "Put on hold", exact: true }).click();
            const dialog = page.getByRole("dialog", { name: "Put on hold", exact: true });
            await dialog.getByRole("button", { name: "Confirm", exact: true }).click();
            await page.getByText("Status: On hold", { exact: true }).waitFor({ timeout: 12000 });
            await dialog.waitFor({ state: "hidden" });
            equal((await plans.readById(plan.id)).state.status, "on_hold");
        } finally {
            await writeFile(release, "");
        }
        const workflow = page.getByRole("complementary", { name: "Plan workflow" });
        const notice = workflow.getByRole("alert").filter({ hasText: /outcome is unknown.*refresh the Plan/i });
        await notice.waitFor({ timeout: 5000 });
        const lifecycle = workflow.getByRole("region", { name: "Plan lifecycle actions" });
        const resume = lifecycle.getByRole("button", { name: "Resume from hold", exact: true });
        equal(await resume.isEnabled(), false);
        await page.getByRole("button", { name: "Refresh", exact: true }).click();
        await notice.waitFor({ state: "hidden" });
        await resume.click();
        await page.getByRole("dialog", { name: "Resume from hold", exact: true }).waitFor();
    });
});
