import { workflowExecutionPreferences } from "@runwield/workflow/execution-preferences";
import { approvalHash, openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { workflowValidationCommand } from "@runwield/workflow/validation-command";
import { join } from "node:path";
import { git } from "../git-test-fixture.ts";
import type { makeSessionProcessFixture } from "./session-process-fixture.ts";

export const reviewTitle = "Review changes inside Desktop";
export const reviewImage = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGNwb9iAFTEMLQkAh6RdwTiYkkIAAAAASUVORK5CYII=";
export const reviewReply = "The change adds a local review fixture.";

export async function prepareCodeReview(
    fixture: Awaited<ReturnType<typeof makeSessionProcessFixture>>,
    additionalChange?: { bash: string; path: string },
) {
    const project = await projects.open(fixture.project);
    const store = openPlanStore(project);
    const draft = await store.plans.write({
        name: "desktop-review", body: `# ${reviewTitle}\n\nUpdate the source and add an image.`,
        settings: { executionAgent: "engineer", collaborationRecommendation: "autonomous" },
    });
    const plan = await store.plans.approve(draft.id, approvalHash(draft.body));
    await workflowExecutionPreferences.update(project.root, "project", { key: "autoMergePlansIntoTargetBranch", enabled: true });
    const ciRuns = join(fixture.home, "review-ci-runs");
    await workflowValidationCommand.save(project.root, `git diff --check && printf x >> "${ciRuns}"`);
    await git(project.root, ["add", "-f", ".wld/settings.json"]);
    await git(project.root, ["commit", "-m", "Configure fixture validation and delivery"]);
    fixture.provider.enqueue(
        { bash: ["printf '\nImplementation for review.\n' >> README.md", additionalChange?.bash].filter(Boolean).join("\n") },
        { taskCompleted: "- Updated the README for review." },
        { inspectDiff: "README.md" },
        ...(additionalChange ? [{ inspectDiff: additionalChange.path }] : []),
        { approveReview: true },
    );
    return { project, plan, ciRuns, ...store };
}
