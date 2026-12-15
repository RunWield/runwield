import { readPublishedDeliverySources } from "@runwield/plans/published-sources";
import type { PlanFrontMatter } from "@runwield/plans";
import { workRecords } from "@runwield/plans/work-records";
import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { captureForegroundProcess } from "@runwield/resources/process";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";
import { selectedPackage } from "@runwield/plans/lifecycle-metadata";
import { publicationCopiesForCheckout } from "@runwield/plans/publication-copies";

import { parsePlanFrontMatter } from "@runwield/plans/format";

async function remoteGit(root: string, remote: string, args: string[]) {
    const result = await captureForegroundProcess("git", { cwd: root, args: ["--git-dir", remote, ...args] });
    if (result.code !== 0) {
        const stderr = new TextDecoder().decode(result.stderr).trim();
        throw new Error(
            `Golden publication Git ${args[0]} failed (exit ${result.code})${stderr ? `: ${stderr}` : ""}.`,
        );
    }
    return new TextDecoder().decode(result.stdout);
}

/** Prove publication from the Store receipt and remote Git ancestry. */
export async function readGoldenPublishedPlan(root: string, name: string, remote: string, head: string) {
    const store = inspectLocalHomeStore(root);
    if (store.kind === "retained-checkout") {
        const markdown = await remoteGit(root, remote, ["show", `${head}:docs/plans/${name}.md`]);
        return { ...parsePlanFrontMatter(markdown), markdown, attemptId: undefined };
    }
    if (store.kind !== "local") throw new Error("Expected a Plan Store with a Git delivery receipt.");
    return await checkoutPlanAccess.withWorkflow(root, name, async () => {
        const plan = await selectedPackage(name);
        const receipt = plan.metadata.workflow?.delivery;
        if (!receipt || receipt.mode === "non_git_in_place")
            throw new Error("Expected a confirmed Git delivery receipt.");
        await remoteGit(root, remote, ["merge-base", "--is-ancestor", receipt.publishedCommit, head]);
        await remoteGit(root, remote, ["merge-base", "--is-ancestor", receipt.validatedCommit, head]);
        const copies = await publicationCopiesForCheckout(root).read(receipt.source);
        for (const copy of copies) {
            const bytes = await remoteGit(root, remote, ["show", `${receipt.publishedCommit}:${copy.path}`]);
            if (bytes !== copy.text) throw new Error(`Published copy differs from the sealed input: ${copy.path}`);
        }
        const sources = await readPublishedDeliverySources(root, {
            phase: "publication_verified",
            packageInput: receipt.source,
            artifactCommit: receipt.publishedCommit,
            planName: name,
            planId: plan.metadata.planId,
        });
        return {
            markdown:
                copies.find((copy) => copy.kind === "plan" && copy.path === `docs/plans/${name}/context.md`)?.text ??
                sources.delivered.body,
            body: sources.delivered.body,
            attrs: { ...sources.delivered.attrs, validatedCommit: receipt.validatedCommit },
            attemptId: receipt.source.attemptId,
        };
    });
}

/** Read the exact execution candidate and the Work Record linked by a published Plan. */
export async function captureGoldenDeliveryEvidence(
    root: string,
    remote: string,
    remoteHead: string,
    plan: PlanFrontMatter,
    artifactPath: string,
) {
    const recordPath = plan.workRecord?.path;
    if (!plan.validatedCommit || !recordPath || !artifactPath)
        throw new Error(`Published Plan ${plan.planId} must identify its validated artifact and Work Record.`);
    const [validatedArtifact, recordText] = await Promise.all([
        remoteGit(root, remote, ["show", `${plan.validatedCommit}:${artifactPath}`]),
        remoteGit(root, remote, ["show", `${remoteHead}:${recordPath}`]),
    ]);
    const record = workRecords.documents.parse(recordText, { path: recordPath, relativePath: recordPath });
    return { validatedArtifact, workRecord: { path: recordPath, attrs: record.attrs } };
}
