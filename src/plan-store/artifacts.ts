import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { managedPlanStoreActive } from "@runwield/plans/managed-project-connection";
import { PlanNotFoundError, type ManualQaSection } from "@runwield/plans/store";
import { join, dirname, relative } from "node:path";
import { plans } from "@runwield/plans";
import { EPIC_MANUAL_QA_FILE_NAME, EPIC_INTEGRATION_REPORT_FILE_NAME } from "@runwield/plans/format";
import { checkoutEpicArtifactPath } from "@runwield/plans/artifact-files";
import { loadPlan } from "./queries.ts";
import {
    appendCheckoutQa,
    findCheckoutQa,
    saveCheckoutArtifact,
    type ArtifactPlanIdentity,
} from "./checkout-artifacts.ts";

function relativeArtifactPath(cwd: string, path: string): string {
    return relative(cwd, path).replaceAll("\\", "/");
}

/** Workflow names and display paths survive for retained checkout attempts and existing metadata. */
export async function workflowEpicArtifacts(cwd: string, epicName: string) {
    const owner = inspectLocalHomeStore(cwd);
    const canonical = managedPlanStoreActive() || owner.kind === "local";
    if (!canonical && owner.kind !== "retained-checkout") throw new Error("Epic artifacts require the admitted Plan.");
    const epic = await loadPlan(cwd, epicName);
    if (!epic) throw new PlanNotFoundError(epicName);
    const { openPlanStoreForCheckout } = await import("./project-plans.ts");
    const epicId = plans.identity.parse(epic.attrs.planId);
    const store = canonical ? openPlanStoreForCheckout(cwd) : undefined;
    if (canonical && (!store || !epicId)) throw new Error("Epic artifacts require the admitted Plan.");
    const plan = { ...epic, name: epicName };
    const qaPath = relativeArtifactPath(
        cwd,
        canonical
            ? join(dirname(plan.path), EPIC_MANUAL_QA_FILE_NAME)
            : checkoutEpicArtifactPath(cwd, epicName, EPIC_MANUAL_QA_FILE_NAME),
    );
    async function childPlan(name: string): Promise<ArtifactPlanIdentity> {
        const child = await loadPlan(cwd, name);
        if (!child) throw new PlanNotFoundError(name);
        return { ...child, name };
    }
    function requireChildId(child: ArtifactPlanIdentity) {
        const id = plans.identity.parse(child.attrs.planId);
        if (!id) throw new Error("Plan artifact access requires a durable Plan ID.");
        return id;
    }
    return {
        integrationReportPath: canonical
            ? join(dirname(plan.path), EPIC_INTEGRATION_REPORT_FILE_NAME)
            : relativeArtifactPath(cwd, checkoutEpicArtifactPath(cwd, epicName, EPIC_INTEGRATION_REPORT_FILE_NAME)),
        async saveIntegrationReport(body: string) {
            if (store && epicId) await store.artifacts.save(epicId, EPIC_INTEGRATION_REPORT_FILE_NAME, body);
            else await saveCheckoutArtifact(cwd, plan, EPIC_INTEGRATION_REPORT_FILE_NAME, body);
        },
        async findManualQaSection(name: string) {
            const child = await childPlan(name);
            const exists =
                store && epicId
                    ? (await store.artifacts.findManualQaSection(epicId, requireChildId(child))).exists
                    : await findCheckoutQa(cwd, plan, child);
            return { exists, relativePath: qaPath };
        },
        async appendManualQaSection(name: string, section: ManualQaSection) {
            const child = await childPlan(name);
            const status =
                store && epicId
                    ? (await store.artifacts.appendManualQaSection(epicId, requireChildId(child), section)).status
                    : await appendCheckoutQa(cwd, plan, child, section);
            return { status, relativePath: qaPath };
        },
    };
}
