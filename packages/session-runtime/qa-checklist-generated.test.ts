import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { workflowEvents } from "@runwield/workflow/events";
import { HostedSession } from "./hosted-session.ts";
import { createQaChecklistGeneratedTool } from "./qa-checklist-generated.ts";
import { readProjectArtifact } from "./read-session-artifact.ts";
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
    const { plans } = openPlanStore(project);
    const epic = await plans.write({ name: "account", type: "epic", body: "# Account" });
    const child = await plans.write({ name: "login", parentId: epic.id, body: "Use the saved account." });
    const writer = await plans.lock(child.id, "Hosted Session");
    await plans.approve(child.id, approvalHash(child.body), writer);
    hostedSession.setActiveExecutionWorkflow({
        project,
        writer,
        planName: child.name,
        triageMeta: { planId: child.id },
        executionAgent: "engineer",
    });

    const checklistMarkdown = "Manual verification steps for login\n\n- [ ] Sign in with a saved account.";
    let agentTurns = 0;
    const port = createValidationSessionPort(hostedSession, {
        semanticReviewPort: {
            async runIsolatedAgentSession({ customTools, sessionManager, userRequest }) {
                agentTurns++;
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
    await handoff();
    assert.equal(
        (await readProjectArtifact(root, `qa/${child.id}`, "epic-artifact")).markdown,
        `## login\n\n${checklistMarkdown}`,
    );
    await handoff();
    assert.equal(agentTurns, 1);
    assert.equal((await plans.review(child.id)).changed, false);
});
