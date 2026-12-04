import { dirname, join, relative } from "node:path";
import { plans } from "./index.ts";
import { EPIC_INTEGRATION_REPORT_FILE_NAME, EPIC_MANUAL_QA_FILE_NAME } from "./format.ts";
import { checkoutEpicArtifactPath } from "./artifact-files.ts";
import { loadPlan } from "./checkout-plan-read.ts";
import { inspectLocalHomeStore } from "./local-plan-owner.ts";
import { readManagedPlan } from "./managed-plan-client.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import {
    appendCheckoutQa,
    bindProjectPlanArtifacts,
    findCheckoutQa,
    saveCheckoutArtifact,
    type ArtifactPlanIdentity,
} from "./project-plan-artifacts.ts";
import { bindProjectPlanStore, checkoutPlanIdentity } from "./project-store-binding.ts";
import { PlanNotFoundError } from "./store-errors.ts";
import type { ManualQaSection } from "./store.ts";

async function workflowPlan(cwd: string, name: string) {
    return managedPlanStoreActive() ? await readManagedPlan(cwd, name) : await loadPlan(cwd, name);
}

function relativeArtifactPath(cwd: string, path: string): string {
    return relative(cwd, path).replaceAll("\\", "/");
}

/** Workflow names and display paths survive for retained checkout attempts and existing metadata. */
export async function workflowEpicArtifacts(cwd: string, epicName: string) {
    const owner = inspectLocalHomeStore(cwd);
    const canonical = managedPlanStoreActive() || owner.kind === "local";
    if (!canonical && owner.kind !== "retained-checkout") throw new Error("Epic artifacts require the admitted Plan.");
    const epic = await workflowPlan(cwd, epicName);
    if (!epic) throw new PlanNotFoundError(epicName);
    const identity = canonical ? checkoutPlanIdentity(cwd) : undefined;
    const epicId = plans.identity.parse(epic.attrs.planId);
    const artifacts = identity
        ? bindProjectPlanArtifacts(bindProjectPlanStore(identity.projectId, { admitted: identity }))
        : undefined;
    if (canonical && (!artifacts || !epicId)) throw new Error("Epic artifacts require the admitted Plan.");
    const plan = { ...epic, name: epicName };
    const qaPath = relativeArtifactPath(
        cwd,
        canonical
            ? join(dirname(plan.path), EPIC_MANUAL_QA_FILE_NAME)
            : checkoutEpicArtifactPath(cwd, epicName, EPIC_MANUAL_QA_FILE_NAME),
    );
    async function childPlan(name: string): Promise<ArtifactPlanIdentity> {
        const child = await workflowPlan(cwd, name);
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
            if (artifacts && epicId) await artifacts.save(epicId, EPIC_INTEGRATION_REPORT_FILE_NAME, body);
            else await saveCheckoutArtifact(cwd, plan, EPIC_INTEGRATION_REPORT_FILE_NAME, body);
        },
        async findManualQaSection(name: string) {
            const child = await childPlan(name);
            const exists =
                artifacts && epicId
                    ? (await artifacts.findManualQaSection(epicId, requireChildId(child))).exists
                    : await findCheckoutQa(cwd, plan, child);
            return { exists, relativePath: qaPath };
        },
        async appendManualQaSection(name: string, section: ManualQaSection) {
            const child = await childPlan(name);
            const status =
                artifacts && epicId
                    ? (await artifacts.appendManualQaSection(epicId, requireChildId(child), section)).status
                    : await appendCheckoutQa(cwd, plan, child, section);
            return { status, relativePath: qaPath };
        },
    };
}
