import { deepEqual, equal, ok } from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openPlanStore, planBodyHash, planRevision } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { makeSessionProcessFixture } from "../../test-support/desktop/session-process-fixture.ts";
import { git } from "../../test-support/git-test-fixture.ts";
import { fillMessage, launchDesktop } from "./testing/desktop-fixture.ts";

async function withPlans(
    check: (context: {
        fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>;
        store: ReturnType<typeof openPlanStore>;
        launch: () => Promise<Awaited<ReturnType<typeof launchDesktop>>>;
    }) => Promise<void>,
) {
    const fixture = await makeSessionProcessFixture();
    let desktop: Awaited<ReturnType<typeof launchDesktop>> | undefined;
    try {
        const project = await projects.open(fixture.project);
        await check({
            fixture,
            store: openPlanStore(project),
            launch: async () => {
                desktop = await launchDesktop(fixture);
                await desktop.page.getByRole("button", { name: "Projects", exact: true }).click();
                await desktop.page.locator(".project-list").getByRole("button", { name: "Plans", exact: true }).click();
                return desktop;
            },
        });
    } finally {
        try {
            await desktop?.close();
        } finally {
            await fixture.cleanup();
        }
    }
}

async function waitForApproval(store: ReturnType<typeof openPlanStore>, planId: string) {
    for (let i = 0; i < 100; i++) {
        const saved = await store.plans.getById(planId);
        if (saved.state.status === "approved") return saved;
        await Bun.sleep(25);
    }
    throw new Error("The saved Plan was not approved.");
}

const scenarioTimeout = { timeout: 45000 };

test("WS-PLAN-3 Review Plan opens an idle draft without a model turn", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
        await writeFile(join(fixture.project, "local-diagram.png"), Buffer.from(png, "base64"));
        const plan = await store.plans.write({
            name: "idle-draft",
            body: "# An idle draft\n\nThe saved scope is visible.\n\n![Local diagram](local-diagram.png)\n",
        });
        const { page, errors, runtimePid } = await launch();
        const failedRequests: string[] = [];
        page.on("response", (response) => {
            if (response.status() >= 400) failedRequests.push(`${response.status()} ${response.url()}`);
        });
        const openPlan = page.getByRole("button", { name: "Open idle-draft details" });
        await openPlan.click();
        await page.getByText("The saved scope is visible.", { exact: true }).waitFor();
        await page.getByRole("button", { name: "Back to Plans" }).click();
        const reopenedScope = "The scope changed while the board was open.";
        const reopened = await store.plans.write({
            id: plan.id,
            body: plan.body.replace("The saved scope is visible.", reopenedScope),
            expectedHash: planBodyHash(plan.body),
        });
        await openPlan.click();
        await page.getByText(reopenedScope, { exact: true }).waitFor({ timeout: 5000 });
        process.kill(runtimePid, "SIGKILL");
        const restart = page.getByRole("button", { name: "Restart runtime", exact: true });
        await restart.waitFor();
        const currentScope = "The scope changed while the runtime was disconnected.";
        await store.plans.write({
            id: plan.id,
            body: reopened.body.replace(reopenedScope, currentScope),
            expectedHash: planBodyHash(reopened.body),
        });
        await restart.click();
        await page.getByText(currentScope, { exact: true }).waitFor({ timeout: 5000 });
        await page.getByRole("button", { name: "Review Plan", exact: true }).click();
        const review = page.getByRole("region", { name: "Plan Review window" });
        await review.getByText(currentScope, { exact: true }).waitFor();
        const diagram = review.getByRole("img", { name: "Local diagram", exact: true });
        await diagram.waitFor();
        equal(await diagram.getAttribute("src"), `data:image/png;base64,${png}`);
        equal((await store.plans.getById(plan.id)).state.status, "draft");
        deepEqual(fixture.provider.requests, []);
        await review.getByRole("button", { name: "More approval options" }).click();
        await review.getByRole("button", { name: /^Approve for Later/ }).click();
        await review.waitFor({ state: "hidden" });
        const saved = await waitForApproval(store, plan.id);
        equal(saved.state.executionId, undefined);
        await page.waitForFunction(() =>
            Boolean(document.querySelector(".session-surface-detail")?.getAttribute("data-session-id")),
        );
        const session = await page.locator(".session-surface-detail").getAttribute("data-session-id");
        await fillMessage(page, "/plan-review");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await review.getByText(currentScope, { exact: true }).waitFor({ timeout: 5000 });
        await review.getByRole("button", { name: "Back", exact: true }).click();
        equal(await page.locator(".session-surface-detail").getAttribute("data-session-id"), session);
        deepEqual(fixture.provider.requests, []);
        deepEqual(failedRequests, []);
        deepEqual(errors, []);
    });
});

test("desktop Plan review stays in the same window", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const plan = await store.plans.write({
            name: "same-window",
            body: "# Same window\n\nReview this exact draft.\n",
        });
        const desktop = await launch();
        const { page, application } = desktop;
        await page.getByRole("button", { name: "Open same-window details" }).click();
        const foreignRequest = await page.evaluate(async (planId) => {
            const { runwieldPlans } = globalThis as typeof globalThis & {
                runwieldPlans: { detail(input: { projectId: string; planId: string }): Promise<never> };
            };
            try {
                await runwieldPlans.detail({ projectId: "foreign-project", planId });
                return "forwarded";
            } catch (failure) {
                return failure instanceof Error ? failure.message : String(failure);
            }
        }, plan.id);
        ok(foreignRequest.includes("This Project was not admitted"), foreignRequest);
        await page.getByRole("button", { name: "Review Plan", exact: true }).click();
        const review = page.getByRole("region", { name: "Plan Review window" });
        await review.getByRole("button", { name: "More approval options" }).click();
        equal(application.windows().length, 1);
        equal(page.frames().length, 1);
        equal(page.url(), "runwield://app/");
        await review.getByRole("button", { name: /^Approve for Later/ }).click();
        await review.waitFor({ state: "hidden" });
        await page.locator('.session-surface-detail[data-session-id]:not([data-session-id=""])').waitFor();
        equal(application.windows().length, 1);
        equal(page.url(), "runwield://app/");
        equal((await waitForApproval(store, plan.id)).state.executionId, undefined);
        deepEqual(fixture.provider.requests, []);
    });
});

test("WS-PLAN-4 child selection reads the chosen Plan without starting work", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const parent = await store.plans.write({ name: "ordered-family", type: "epic", body: "# Ordered family\n" });
        const first = await store.plans.write({
            name: "z-child",
            parentId: parent.id,
            settings: { order: 1 },
            body: "# Z child\n",
        });
        const second = await store.plans.write({
            name: "a-child",
            parentId: parent.id,
            settings: { order: 2 },
            body: "# A child\n",
        });
        const { page } = await launch();
        await page.getByRole("button", { name: "Open ordered-family details" }).click();
        const picker = page.getByRole("button", { name: "Open a child Plan" });
        await picker.click();
        const children = page.getByRole("list", { name: "Child Plans" });
        deepEqual(await children.getByRole("button").allTextContents(), ["Z child", "A child"]);
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await children.waitFor({ state: "hidden" });
        await picker.click();
        await children.getByRole("button", { name: "A child" }).click();
        await page.getByRole("heading", { name: "A child" }).first().waitFor();
        equal(await picker.count(), 0);
        for (const plan of [parent, first, second]) equal((await store.plans.getById(plan.id)).state.status, "draft");
        deepEqual(fixture.provider.requests, []);
    });
});

test("WS-DESKTOP-7 Plan Home saves the displayed revision and retains a stale draft", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        for (const type of ["change", "epic"] as const)
            await store.plans.write({ name: `${type}-body`, type, body: `# ${type} body\n` });
        const linkedRoot = join(fixture.home, "linked-checkout");
        await git(fixture.project, ["worktree", "add", "--detach", linkedRoot, "HEAD"]);
        const linkedStore = openPlanStore(await projects.open(linkedRoot));
        const otherRoot = join(fixture.home, "other-project");
        await mkdir(otherRoot);
        await git(otherRoot, ["init", "-b", "main"]);
        const { application, page } = await launch();
        for (const type of ["change", "epic"] as const) {
            const plan = await store.plans.get(`${type}-body`);
            await page.getByRole("button", { name: `Open ${type}-body details` }).click();
            await page.getByRole("button", { name: "Edit", exact: true }).click();
            const editor = page.locator(".workspace-plan-document [contenteditable=true]").first();
            await editor.fill(
                `Visible ${type} edit\n\n${Array.from({ length: 35 }, (_, i) => `Section ${i + 1}`).join("\n\n")}`,
            );
            await page.getByRole("button", { name: "Save", exact: true }).click();
            await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
            const updated = await linkedStore.plans.getById(plan.id);
            ok(updated.body.includes(`Visible ${type} edit`), updated.body);
            if (type === "change") {
                const reading = page.locator(".desktop-plan-home .rw-plannotator-scroll-area");
                equal(await reading.evaluate((element) => ((element.scrollTop = 400), element.scrollTop)), 400);
                await page.waitForFunction(
                    (revision) =>
                        Object.entries(localStorage).some(
                            ([key, value]) =>
                                key.startsWith("runwield:plan-position:") &&
                                key.endsWith(`:${revision}`) &&
                                value === "400",
                        ),
                    planRevision(updated),
                );
                await page.getByRole("button", { name: "Back to Plans" }).click();
                await page.getByRole("button", { name: "Open change-body details" }).click();
                await page.waitForFunction(
                    () => document.querySelector(".desktop-plan-home .rw-plannotator-scroll-area")?.scrollTop === 400,
                );
            }
            await page.getByRole("button", { name: "Edit", exact: true }).click();
            await editor.fill(`Unsent ${type} draft`);
            await page.getByText("Unsaved changes", { exact: true }).waitFor();
            if (type === "change") {
                await page.getByRole("button", { name: "Projects", exact: true }).click();
                await application.evaluate(({ dialog }, root) => {
                    dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [root] });
                }, otherRoot);
                await page.getByRole("button", { name: "Open Project", exact: true }).click();
                await page.getByLabel("Display name", { exact: true }).fill("Other Plans Project");
                await page.getByRole("button", { name: "Link Project", exact: true }).click();
                const rows = page.locator(".project-list li");
                const otherRow = rows.filter({ hasText: "Other Plans Project" });
                await otherRow.getByRole("button", { name: "Plans", exact: true }).click();
                await page.getByRole("banner").getByText("Other Plans Project · Plans", { exact: true }).waitFor();
                equal(await page.getByRole("button", { name: "Open change-body details" }).count(), 0);
                await page.getByRole("button", { name: "Projects", exact: true }).click();
                await rows
                    .filter({ hasNotText: "Other Plans Project" })
                    .getByRole("button", { name: "Plans", exact: true })
                    .click();
                await page.getByRole("button", { name: "Open change-body details" }).click();
                await page.getByRole("button", { name: "Restore draft", exact: true }).click();
                ok((await editor.textContent())?.includes("Unsent change draft"));
                equal((await linkedStore.plans.getById(plan.id)).body, updated.body);
            }
            const savedBody = `# Newer ${type} body\n`;
            await store.plans.write({ id: plan.id, body: savedBody, expectedHash: planBodyHash(updated.body) });
            await page.getByRole("button", { name: "Back to Plans" }).click();
            await page.getByRole("button", { name: `Open ${type}-body details` }).click();
            await page.getByRole("button", { name: "Restore draft" }).click();
            ok((await editor.textContent())?.includes(`Unsent ${type} draft`));
            await page.getByRole("button", { name: "Save", exact: true }).click();
            await page.getByText(/saved Plan changed/i).waitFor();
            equal((await store.plans.getById(plan.id)).body, savedBody);
            await page.getByRole("button", { name: "Back to Plans" }).click();
        }
        deepEqual(fixture.provider.requests, []);
    });
});

test("WS-DESKTOP-7: a body save reply preserves text typed while the save is pending", scenarioTimeout, async () => {
    await withPlans(async ({ store, launch }) => {
        const plan = await store.plans.write({ name: "delayed-save", body: "# Saved scope\n" });
        const { page, runtimeWorkerPid } = await launch();
        ok(runtimeWorkerPid, "the ACP worker must be running");
        await page.getByRole("button", { name: "Open delayed-save details" }).click();
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const editor = page.locator(".workspace-plan-document [contenteditable=true]").first();
        await editor.fill("First explicit save.");
        process.kill(runtimeWorkerPid, "SIGSTOP");
        try {
            // Confirm the worker has stopped before sending a save request.
            const deadline = performance.now() + 5000;
            const statusCommand = ["ps", "-p", String(runtimeWorkerPid), "-o", "stat="];
            for (;;) {
                const status = Bun.spawnSync(statusCommand);
                const state = status.stdout.toString().trim();
                ok(
                    status.success && state,
                    `Could not read ACP worker ${runtimeWorkerPid} state: ${status.stderr.toString().trim()}`,
                );
                if (state.startsWith("T")) break;
                ok(performance.now() < deadline, `ACP worker ${runtimeWorkerPid} did not stop (last state: ${state}).`);
                await Bun.sleep(25);
            }
            await page.getByRole("button", { name: "Save", exact: true }).click();
            await page.getByLabel("Saving", { exact: true }).waitFor();
            await editor.fill("Typed after Save.");
            equal((await store.plans.getById(plan.id)).body, plan.body, "the save must still be pending");
        } finally {
            process.kill(runtimeWorkerPid, "SIGCONT");
        }
        const restore = page.getByRole("button", { name: "Restore draft", exact: true });
        await restore.waitFor({ timeout: 5000 });
        ok((await store.plans.getById(plan.id)).body.includes("First explicit save."));
        await restore.click();
        ok((await editor.textContent())?.includes("Typed after Save."));
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
        ok((await store.plans.getById(plan.id)).body.includes("Typed after Save."));
    });
});

test("R2-12: review edits survive Back with an unfinished draft notice open", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const plan = await store.plans.write({ name: "two-review-drafts", body: "# Saved review scope\n" });
        const { page } = await launch();
        await page.getByRole("button", { name: "Open two-review-drafts details" }).click();
        const open = page.getByRole("button", { name: /^(Open Plan Review|Review Plan)$/ });
        const review = page.getByRole("region", { name: "Plan Review window" });
        const edit = async (text: string) => {
            await review.getByRole("button", { name: "Edit", exact: true }).click();
            await review.locator("[contenteditable=true]").first().fill(text);
            await review.getByRole("button", { name: "Save", exact: true }).click();
        };
        const back = review.getByRole("button", { name: "Back", exact: true });
        const restore = review.getByRole("button", { name: "Restore draft", exact: true });
        await open.click();
        await edit("First unsent review edit.");
        await back.click();
        await open.click();
        await restore.waitFor();
        await edit("Second unsent review edit.");
        await back.click();
        await open.click();
        await restore.first().click();
        await review.getByText("Second unsent review edit.", { exact: true }).first().waitFor({ timeout: 5000 });
        await restore.click();
        await review.getByText("First unsent review edit.", { exact: true }).first().waitFor({ timeout: 5000 });
        equal((await store.plans.getById(plan.id)).body, plan.body);
        deepEqual(fixture.provider.requests, []);
    });
});

test(
    "Plan Review keeps the earlier draft separate after refresh and does not send it on disconnect",
    scenarioTimeout,
    async () => {
        await withPlans(async ({ fixture, store, launch }) => {
            const base = "# Earlier Plan\n\nThe original body.\n";
            const plan = await store.plans.write({ name: "review-recovery", body: base });
            const { page, application, runtimePid } = await launch();
            await page.getByRole("button", { name: "Open review-recovery details" }).click();
            await page.getByRole("button", { name: "Review Plan", exact: true }).click();
            const review = page.getByRole("region", { name: "Plan Review window" });
            await review.getByRole("button", { name: "Edit", exact: true }).click();
            const editor = review.locator("[contenteditable=true]").first();
            await editor.fill("Unsent review text.");
            await review.getByRole("button", { name: "Save", exact: true }).click();
            await review.getByRole("button", { name: "Back", exact: true }).click();
            await page.getByRole("button", { name: /^(Open Plan Review|Review Plan)$/ }).click();
            await review.getByRole("button", { name: "Restore draft", exact: true }).click();
            await review.getByText("Unsent review text.", { exact: true }).first().waitFor();
            const newer = "# Newer Plan\n\nThe current saved body.\n";
            const project = await projects.open(fixture.project);
            await writeFile(join(project.path, "plans", plan.name, "body.md"), newer);
            await review.getByRole("button", { name: "More approval options" }).click();
            await review.getByRole("button", { name: /^Approve for Later/ }).click();
            await review.getByText(/The displayed Plan revision changed/).waitFor();
            await review.getByRole("button", { name: "Refresh Review", exact: true }).click();
            await review.getByText("The current saved body.", { exact: true }).waitFor();
            await review.getByText("View earlier draft", { exact: true }).click();
            await review.getByText(/^# Earlier Plan/).waitFor();
            await review.getByText("Unsent review text.", { exact: true }).waitFor();
            equal(await review.getByRole("button", { name: "Restore draft", exact: true }).count(), 0);
            await review.getByRole("button", { name: "Edit", exact: true }).click();
            await editor.fill("Unsent edit of the current revision.");
            await review.getByRole("button", { name: "Save", exact: true }).click();
            await review.getByRole("button", { name: "Back", exact: true }).click();
            await page.getByRole("button", { name: /^(Open Plan Review|Review Plan)$/ }).click();
            await review.getByRole("button", { name: "Restore draft", exact: true }).click({ timeout: 5000 });
            await review.getByText("Unsent edit of the current revision.", { exact: true }).first().waitFor();
            await review.getByText("View earlier draft", { exact: true }).click();
            process.kill(runtimePid, "SIGKILL");
            await review.getByText(/Runtime interrupted/).waitFor();
            await review.getByText("Unsent review text.", { exact: true }).waitFor();
            equal(application.windows().length, 1);
            const saved = await store.plans.getById(plan.id);
            equal(saved.body, newer);
            equal(saved.state.status, "draft");
            deepEqual(fixture.provider.requests, []);
            await review.getByRole("button", { name: "Back", exact: true }).click();
            await page.getByRole("button", { name: "Restart runtime", exact: true }).click();
            await page.getByRole("button", { name: "Restart runtime", exact: true }).waitFor({ state: "hidden" });
        });
    },
);

test("An Agent's review reopens in its Session and shows the next discussion reply", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const { page, application, errors } = await launch();
        await page.getByRole("button", { name: "+ New Session", exact: true }).click();
        await page.locator('.session-surface-detail[data-phase="idle"]').waitFor();
        await page.getByRole("combobox", { name: "Agent", exact: true }).selectOption("planner");
        const send = page.getByRole("button", { name: "Send", exact: true });
        const body = "# Agent-submitted Plan\n\nKeep the headings in order.\n";
        fixture.provider.enqueue({ writePlan: { name: "agent-review", body } }, { text: "Saved without review." });
        await fillMessage(page, "Save quietly first.");
        await send.click();
        await page.getByText("Saved without review.", { exact: true }).waitFor();
        await page.locator('.session-surface-detail[data-phase="idle"]').waitFor();
        const saved = await store.plans.get("agent-review");
        const review = page.getByRole("region", { name: "Plan Review window" });
        equal(await review.count(), 0);
        fixture.provider.enqueue(
            { writePlan: { id: saved.id, mode: "review" } },
            { text: "The scope should stay the same." },
            { text: "Review finished." },
        );
        await fillMessage(page, "Submit that Plan for review.");
        await send.click();
        await page.getByRole("button", { name: "Review Plan", exact: true }).click();
        await review.getByText("Keep the headings in order.", { exact: true }).waitFor();
        await review.getByRole("button", { name: "Open annotations sidebar", exact: true }).click();
        await review.getByRole("textbox", { name: "Message Planner", exact: true }).fill("Should the scope change?");
        await review.getByRole("button", { name: "Send to Planner", exact: true }).click();
        await review.getByText("The scope should stay the same.", { exact: true }).waitFor();
        equal((await store.plans.getById(saved.id)).body, body);
        await review.getByRole("button", { name: "More approval options" }).click();
        await review.getByRole("button", { name: /^Approve for Later/ }).click();
        await review.getByRole("button", { name: "Approve as is", exact: true }).click();
        await review.waitFor({ state: "hidden" });
        equal((await waitForApproval(store, saved.id)).state.executionId, undefined);
        equal(application.windows().length, 1);
        equal(page.url(), "runwield://app/");
        deepEqual(errors, []);
    });
});

test("Sequence review keeps the selected child and reading position when reopened", scenarioTimeout, async () => {
    await withPlans(async ({ fixture, store, launch }) => {
        const parent = await store.plans.write({
            name: "review-sequence",
            type: "sequence",
            body: "# Sequence overview\n",
        });
        const body =
            "# Long child\n\n" +
            Array.from({ length: 40 }, (_, i) => `## Check ${i + 1}\n\nRead this section.\n\n`).join("");
        await store.plans.write({ name: "long-child", parentId: parent.id, body });
        const { page } = await launch();
        await page.getByRole("button", { name: "Open review-sequence details" }).click();
        const open = page.getByRole("button", { name: "Review Plan", exact: true });
        await open.click();
        const review = page.getByRole("region", { name: "Plan Review window" });
        const child = review.getByRole("tab", { name: "1. Long child", exact: true });
        await child.click();
        const scroll = review
            .getByRole("tabpanel", { name: "1. Long child", exact: true })
            .locator(".rw-plannotator-scroll-area");
        const viewport = await scroll.evaluate((element) => {
            element.scrollTop = 900;
            return {
                bottom: element.getBoundingClientRect().bottom,
                windowHeight: globalThis.innerHeight,
                top: element.scrollTop,
            };
        });
        ok(viewport.bottom <= viewport.windowHeight, JSON.stringify(viewport));
        equal(viewport.top, 900);
        await page.waitForFunction(() =>
            Object.entries(localStorage).some(
                ([key, value]) => key.startsWith("runwield:review-position:") && value === "900",
            ),
        );
        await review.getByRole("button", { name: "Back", exact: true }).click();
        await page.getByRole("button", { name: /^(Open Plan Review|Review Plan)$/ }).click();
        equal(await child.getAttribute("aria-selected"), "true");
        await scroll.waitFor();
        equal(await scroll.evaluate((element) => element.scrollTop), 900);
        deepEqual(fixture.provider.requests, []);
    });
});
