/** Disposable owner Workspace for checking saved Plan and Work Record views. */
import fs from "node:fs/promises";
import { join } from "node:path";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { capturePlanReview, reviewRequest } from "@runwield/session-runtime/plan-review";
import { submitPlanForReview } from "@runwield/browser-review/plan-review";
import { startWorkspaceServer } from "./server.ts";

const directory = process.argv[2];
if (!directory) throw new Error("Supply a disposable evidence directory.");
const sequence = process.argv.includes("--sequence");
const root = join(directory, sequence ? "sequence-project" : "project");
const emptyRoot = join(directory, "empty-project");
await Promise.all([fs.mkdir(root, { recursive: true }), fs.mkdir(emptyRoot, { recursive: true })]);
await fs.writeFile(join(root, "README.md"), "# Project files\n");
await fs.writeFile(join(directory, "project-root.txt"), root);
await fs.writeFile(join(directory, "empty-root.txt"), emptyRoot);

const savedProject = await projects.open(root);
const { plans, workRecords } = openPlanStore(savedProject);
const existing = await plans.list();
const entry = existing.find(({ name }) => name === "qa-plan");
const plan = entry
    ? await plans.get(entry.id)
    : await plans.write({
          name: "qa-plan",
          type: sequence ? "sequence" : "change",
          body: [
              "# Canonical home Plan",
              "",
              "Revision one: home authority.",
              "",
              "[Validation](#validation)",
              "",
              "## Validation",
              "",
              "Verify the saved Plan and its Work Record.",
              "",
              "## Manual QA",
              "",
              "Check keyboard and phone navigation.",
          ].join("\n"),
          initialSettings: { workKind: "FEATURE", complexity: "MEDIUM" },
      });
if (!existing.some(({ name }) => name === "qa-child")) {
    await plans.write({
        name: "qa-child",
        parentId: sequence ? plan.id : undefined,
        body: "# Child home Plan\n\n## Validation\n\nOpen the parent Plan and check the child list.",
        initialSettings: { order: 1, executionAgent: "engineer", collaborationRecommendation: "autonomous" },
    });
}
if (process.argv.includes("--malformed") && !existing.some(({ name }) => name === "broken-qa")) {
    const broken = await plans.write({ name: "broken-qa", body: "# Plan with damaged metadata" });
    await fs.writeFile(join(savedProject.path, "plans", broken.name, `${broken.id}.json`), "{");
}

await workRecords.write({
    name: "qa-work-record",
    sourceKey: `qa:${plan.id}`,
    body: "# Workspace QA Work Record\n\nChecked the Plan and child navigation.",
    planIds: [plan.id],
    completionMode: "user_verified",
});

const store = openOwnerCoordinationStore({ dbPath: join(directory, "owner.sqlite3") });
const project = store.projects.register({ root, displayName: "Home Plan verification" });
const emptyProject = store.projects.register({ root: emptyRoot, displayName: "Empty Project" });
await fs.writeFile(join(directory, "empty-project-id.txt"), emptyProject.projectId);
const pairing = store.createPairingRequest();
store.approvePairingRequest(pairing.code);
const device = store.claimPairingRequest(pairing.proof);
await fs.writeFile(join(directory, "browser-auth.json"), JSON.stringify(device), { mode: 0o600 });
const port = sequence ? 5191 : 5189;
startWorkspaceServer({ mode: "owner", host: "127.0.0.1", port, store });
const planUrl = `http://127.0.0.1:${port}/projects/${project.projectId}/plans/${plan.id}`;
await fs.writeFile(join(directory, "plan-url.txt"), planUrl);
console.log(planUrl);

if (sequence || process.argv.includes("--review")) {
    const snapshot = await capturePlanReview(plans, plan.id);
    const request = reviewRequest(snapshot, "architect", root);
    const result = await submitPlanForReview({
        ...request,
        cwd: root,
        planId: plan.id,
        planContent: plan.body,
        expectedRevision: snapshot.documents[0].hash,
        browser: { open: () => Promise.resolve(false) },
        onSurfaceReady: (surface) => {
            void fs.writeFile(join(directory, "review-url.txt"), surface.url);
            console.log(`Review: ${surface.url}`);
        },
    });
    await fs.writeFile(join(directory, "review-result.json"), JSON.stringify(result));
}
