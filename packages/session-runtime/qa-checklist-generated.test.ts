import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { approvalHash, openPlanStore, planBodyHash, planRevision } from "@runwield/plan-store";
import { projectGit, projects } from "@runwield/projects";
import { setExactProjectCustomSetting } from "@runwield/pi-ai/settings";
import { parseDeliveryReport } from "@runwield/workflow/delivery-report";
import { resolveEpicContinuation } from "@runwield/workflow/epic-continuation";
import { runValidationAttempt } from "@runwield/workflow/validation-supervisor";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { workflowEvents } from "@runwield/workflow/events";
import { HostedSession } from "./hosted-session.ts";
import { createQaChecklistGeneratedTool } from "./qa-checklist-generated.ts";
import { readProjectArtifact } from "./read-session-artifact.ts";
import { sessionMechanicalValidation } from "./mechanical-validation.ts";
import { createValidationSessionPort } from "./validation-session-adapter.ts";

test("Epic checklist evidence leaves the approved child body intact and survives retry and archive", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-epic-qa-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = await projects.open(root);
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "account", type: "epic", body: "# Account" });
    const child = await plans.write({
        name: "login",
        parentId: epic.id,
        body: "# Login\n\n## Manual QA\n\nCheck login with a saved account.\n",
    });
    const writer = await plans.lock(child.id, "test");
    const approvedHash = approvalHash(child.body);
    await plans.approve(child.id, approvedHash, writer);
    const completed = await plans.advance(writer, {
        type: "user_verify",
        at: "2026-12-15T00:00:00.000Z",
        note: "Confirmed login.",
    });
    await plans.unlock(writer);

    const childHeading = "## Login";
    const checklist = "- [ ] Sign in from a new tab.";
    const generated = `${childHeading}\n\n${checklist}`;
    const digest = createHash("sha256").update(generated).digest("hex");
    const tool = createQaChecklistGeneratedTool({
        projectRoot: root,
        epicPlanName: epic.id,
        childPlanName: child.id,
        childHeading,
    });
    const generate = (checklistMarkdown: string) =>
        tool.execute("checklist", { checklistMarkdown }, undefined, undefined, {} as ExtensionToolContext);
    assert.equal((await generate(checklist)).details.outcome, "recorded");

    const saved = await plans.get(child.id);
    assert.equal(saved.body, child.body);
    assert.deepEqual(saved.state, completed.state);
    assert.equal(saved.manualQaAttachment, digest);
    assert.equal((await plans.review(child.id)).changed, false);

    const folder = join(project.path, "plans", epic.name, "children", child.name);
    const metadata = await readFile(join(folder, `${child.id}.json`), "utf8");
    assert.ok(!metadata.includes("Sign in from a new tab"));
    const artifactPath = `qa/${child.id}`;
    assert.equal((await readProjectArtifact(root, artifactPath, "epic-artifact")).markdown, generated);

    const annotated = generated.replace("[ ]", "[x]");
    await writeFile(join(folder, "attachments", digest), annotated);
    assert.equal((await generate("- [ ] A different suggestion.")).details.outcome, "already_present");
    await plans.archive(epic.id);
    assert.equal((await readProjectArtifact(root, artifactPath, "epic-artifact")).markdown, annotated);
    await plans.restore(epic.id);
    assert.equal((await readProjectArtifact(root, artifactPath, "epic-artifact")).markdown, annotated);
});

test("the validation handoff generates an Epic child checklist and reuses the saved evidence", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-epic-qa-handoff-"));
    const hostedSession = new HostedSession({ id: crypto.randomUUID(), cwd: root });
    t.after(async () => {
        await hostedSession.dispose();
        await rm(root, { recursive: true, force: true });
    });
    const project = await projects.open(root);
    const { plans, workRecords } = openPlanStore(project);
    const epic = await plans.write({ name: "account", type: "epic", body: "# Account" });
    const child = await plans.write({ name: "login", parentId: epic.id, body: "Use the saved account." });
    const writer = await plans.lock(child.id, "Hosted Session");
    const approved = await plans.approve(child.id, approvalHash(child.body), writer);
    const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    await plans.advance(writer, { type: "implement" }, planRevision(started));
    setExactProjectCustomSetting("codereview", "none", root);
    setExactProjectCustomSetting("generateManualQaChecklist", true, root);
    await workflowValidationCommand.save(root, "true", "exact-project");
    const existing = await workRecords.write({ name: "Login", body: "Earlier delivery.", planIds: [child.id] });

    const checklistMarkdown = "Manual verification steps for login\n\n- [ ] Sign in with a saved account.";
    let agentTurns = 0;
    let progressAtQa: ReturnType<ReturnType<typeof createValidationSessionPort>["getCurrentProgress"]>;
    let reportAtQa: string | undefined;
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            async runIsolatedAgentSession({ customTools, sessionManager, userRequest }) {
                agentTurns++;
                progressAtQa = port.getCurrentProgress();
                reportAtQa = await plans.deliveryReport(child.id);
                assert.ok(userRequest.includes(child.body));
                const tool = customTools?.find(({ name }) => name === "qa_checklist_generated");
                assert.ok(tool);
                const source = { sessionManager, dispose() {} };
                await workflowEvents(hostedSession).withSource(source, () =>
                    tool.execute(
                        "test-epic-qa",
                        { checklistMarkdown },
                        undefined,
                        undefined,
                        {} as ExtensionToolContext,
                    ),
                );
                return [];
            },
        },
    });
    const handoff = () =>
        port.runPostVerificationHandoffs({
            planName: child.name,
            planId: child.id,
            planContent: child.body,
            projectRoot: root,
            pendingPublication: true,
        });
    let planAtCompletion: ReturnType<typeof plans.get> | undefined;
    const reportMessageIds: Array<string | undefined> = [];
    hostedSession.setEventSink((event) => {
        if (event.type === "system_status" && event.validationProgress?.deliveryReport) {
            planAtCompletion ??= plans.get(child.id);
            reportMessageIds.push(event.messageId);
        }
    });
    const result = await runValidationAttempt({
        projectRoot: root,
        planName: child.name,
        writer,
        runtime: {
            kind: "core",
            session: port,
            bindPorts: () => ({
                session: port,
                git: projectGit,
                localCI: {
                    run: (options) => sessionMechanicalValidation.run({ ...options, hostedSession: hostedSession }),
                },
            }),
        },
    });
    assert.ok((await planAtCompletion)?.validationCheckpoint, "The first report must precede checkpoint removal.");
    assert.equal((await plans.get(child.id)).validationCheckpoint, undefined);
    assert.equal(progressAtQa?.outcome, "verified", "The Session must show completion before Manual QA starts.");
    assert.ok(progressAtQa?.deliveryReport);
    assert.ok(reportAtQa, "The first report must be on disk before Manual QA starts.");
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(result.reason, undefined);
    const finalJson = await plans.deliveryReport(child.id);
    assert.ok(finalJson);
    const report = parseDeliveryReport(finalJson);
    assert.equal(report.rows.find(({ label }) => label === "Work Record")?.outcome, "Linked");
    assert.deepEqual(port.getCurrentProgress()?.deliveryReport?.rows, report.rows);
    assert.ok(reportMessageIds[0]);
    assert.deepEqual(reportMessageIds, [reportMessageIds[0], reportMessageIds[0]]);
    assert.equal(report.artifacts.find(({ kind }) => kind === "work-record")?.path, `work-records/${existing.id}`);
    assert.equal(
        (await readProjectArtifact(root, `qa/${child.id}`, "epic-artifact")).markdown,
        `## login\n\n${checklistMarkdown}`,
    );
    await handoff();
    assert.equal(agentTurns, 1);
    assert.equal((await plans.review(child.id)).changed, false);
    setExactProjectCustomSetting("generateManualQaChecklist", false, root);
    await handoff();
    assert.equal(agentTurns, 1);
    assert.equal(
        (await readProjectArtifact(root, `qa/${child.id}`, "epic-artifact")).markdown,
        `## login\n\n${checklistMarkdown}`,
    );
});

test("CORE-VAL-25: an Epic repair gets no Manual QA checklist when the setting is on", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-epic-repair-qa-"));
    const session = new HostedSession({ id: crypto.randomUUID(), cwd: root });
    t.after(async () => {
        await session.dispose();
        await rm(root, { recursive: true, force: true });
    });
    const { plans, workRecords } = openPlanStore(await projects.open(root));
    const epic = await plans.write({ name: "account", type: "epic", body: "# Account" });
    const findings = await plans.import({
        name: "integration-repair",
        parentId: epic.id,
        body: "# Findings\n\nRestore the account before redirecting.",
        sourceKey: `epic-repair:${epic.id}:head:report`,
    });
    const repair = await plans.write({
        id: findings.id,
        expectedHash: planBodyHash(findings.body),
        body: findings.body + "\n\n# Plan\n\nMove session restore before redirect.",
    });
    const dependent = await plans.write({
        name: "account-history",
        parentId: epic.id,
        body: "# Account history",
        dependencies: [repair.id],
    });
    const writer = await plans.lock(repair.id, "Hosted Session");
    const approved = await plans.approve(repair.id, approvalHash(repair.body), writer);
    const started = await plans.start(writer, planRevision(approved), { mode: "non_git_in_place" });
    await plans.advance(writer, { type: "implement" }, planRevision(started));
    setExactProjectCustomSetting("codereview", "none", root);
    setExactProjectCustomSetting("generateManualQaChecklist", true, root);
    await workflowValidationCommand.save(root, "true", "exact-project");

    const statuses: string[] = [];
    session.setEventSink((event) => {
        if (event.type === "system_status") statuses.push(event.message);
    });
    let operatorTurns = 0;
    const port = createValidationSessionPort(session, {
        semanticReviewPort: {
            runIsolatedAgentSession() {
                operatorTurns++;
                return Promise.resolve([]);
            },
        },
    });
    const result = await runValidationAttempt({
        projectRoot: root,
        planName: repair.name,
        writer,
        runtime: {
            kind: "core",
            session: port,
            bindPorts: () => ({
                session: port,
                git: projectGit,
                localCI: {
                    run: (options) => sessionMechanicalValidation.run({ ...options, hostedSession: session }),
                },
            }),
        },
    });
    assert.equal(result.kind, "verified", result.reason ?? "Expected verified delivery.");
    assert.equal(operatorTurns, 0);
    assert.ok(!statuses.some((message) => /manual QA|test list|Generating the Work Record/i.test(message)));
    assert.equal((await plans.get(repair.id)).manualQaAttachment, undefined);
    assert.deepEqual(await workRecords.list(), []);
    const report = await plans.deliveryReport(repair.id);
    assert.ok(report);
    const rows = parseDeliveryReport(report).rows;
    assert.equal(rows.find(({ label }) => label === "Mechanical tests / CI")?.outcome, "Passed");
    assert.equal(rows.find(({ label }) => label === "Work Record")?.outcome, "Skipped");
    assert.equal(
        (await resolveEpicContinuation({ cwd: root, completedPlanId: repair.id, completedPlanName: repair.name }))
            .childPlanName,
        dependent.name,
    );
});
