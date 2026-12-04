import { projects } from "@runwield/projects";
import {
    prepareRegistryForMigration,
    prepareRegistryFromPlanEvidence,
} from "@runwield/project-runtime/registry-maintenance";

import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { managedPlanStoreActive } from "./managed-project-connection.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { readManagedRetainedExecution } from "./managed-plan-client.ts";

import { readdir as fsReaddir, readFile as fsReadFile } from "node:fs/promises";
/** Read-only identity evidence for repairing a registry that cannot route normal reads. */
import { join } from "node:path";
import { type PlanFrontMatter } from "./document.ts";
import { parsePlanFrontMatter, isEpicArtifactPlanName, PLANS_DIR_NAME } from "./format.ts";

interface DiagnosticAttempt {
    id: string;
    planId?: string;
    planName: string;
    path: string;
    status: string;
    documentSelected?: boolean;
}

interface PlanIdentityDocument {
    name: string;
    path: string;
    attrs: PlanFrontMatter;
}

async function readDocuments(root: string, prefix: string[] = []): Promise<PlanIdentityDocument[]> {
    const documents: PlanIdentityDocument[] = [];
    const directory = join(root, PLANS_DIR_NAME, ...prefix);
    try {
        for await (const entry of await fsReaddir(directory, { withFileTypes: true })) {
            if (entry.isDirectory() && !entry.name.endsWith(".md")) {
                if (prefix.length === 0 && entry.name === "archived") continue;
                documents.push(...(await readDocuments(root, [...prefix, entry.name])));
            } else if (entry.isFile() && entry.name.endsWith(".md")) {
                const name = [...prefix, entry.name.slice(0, -3)].join("/");
                if (isEpicArtifactPlanName(name)) continue;
                const path = join(directory, entry.name);
                try {
                    const { attrs } = parsePlanFrontMatter(await fsReadFile(path, "utf8"));
                    documents.push({ name, path, attrs });
                } catch {
                    // Malformed documents are reported by doctor, never identity proof.
                }
            }
        }
    } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    return documents;
}

/**
 * These are raw documents, not an editable catalogue or joined controller view.
 * Known attempts can only obtain identity evidence from their execution directory.
 * Legacy rows without a stable ID may still use explicit on-disk recovery hints.
 */
export async function inspectPlanIdentityDocuments(
    projectRoot: string,
    attempts: DiagnosticAttempt[],
): Promise<PlanIdentityDocument[]> {
    return await readLocalHomeStore(
        projectRoot,
        () => inspectDocumentsInProject(projectRoot, attempts),
        () => [],
    );
}
async function inspectDocumentsInProject(
    projectRoot: string,
    attempts: DiagnosticAttempt[],
): Promise<PlanIdentityDocument[]> {
    if (managedPlanStoreActive()) {
        const documents: PlanIdentityDocument[] = await checkoutPlanDocuments.open(projectRoot).list();
        for (const attempt of attempts) {
            if (documents.some((plan) => plan.attrs.planId === attempt.planId)) continue;
            const retained = await readManagedRetainedExecution(
                projectRoot,
                attempt.planId || attempt.planName,
                attempt.id,
            );
            if (!retained || retained.attempt.path !== attempt.path) continue;
            const original = (await readDocuments(attempt.path)).find(
                (plan) => plan.attrs.planId === retained.planId && plan.name === retained.planName,
            );
            if (original) documents.push({ ...original, attrs: { ...original.attrs, ...retained.controller.state } });
        }
        return documents;
    }
    if (currentPackageProject()) return await checkoutPlanDocuments.open(projectRoot).list();
    const primary = await readDocuments(projectRoot);
    const primaryPaths = new Set(primary.map((plan) => plan.path));
    const selected = attempts.filter((attempt) => attempt.status !== "abandoned" || attempt.documentSelected);
    const documents = primary.filter(
        (plan) => !selected.some((attempt) => attempt.planId && attempt.planId === plan.attrs.planId),
    );
    for (const attempt of selected) {
        for (const plan of await readDocuments(attempt.path)) {
            const matches = attempt.planId
                ? plan.attrs.planId === attempt.planId
                : plan.attrs.worktreeId === attempt.id || plan.name === attempt.planName;
            if (!matches) continue;
            const duplicate = documents.findIndex(
                (candidate) =>
                    primaryPaths.has(candidate.path) &&
                    candidate.name === plan.name &&
                    candidate.attrs.planId === plan.attrs.planId,
            );
            if (duplicate >= 0) documents.splice(duplicate, 1);
            documents.push(plan);
        }
    }
    return documents;
}

/** Reconcile older registry records against the active Plan store's identity evidence. */
export async function prepareWorktreeRegistry(projectRoot: string) {
    const registry = await prepareRegistryForMigration(projectRoot);
    if (registry.kind === "ready") return registry.entries;
    const evidence = await inspectPlanIdentityDocuments(projects.checkout.primaryRoot(projectRoot), registry.entries);
    return await prepareRegistryFromPlanEvidence(projectRoot, evidence);
}
