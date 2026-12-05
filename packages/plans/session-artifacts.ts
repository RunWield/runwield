import { checkoutPlanDocuments } from "./checkout-plan-documents.ts";
import { readLocalHomeStore } from "./local-plan-owner.ts";
import { currentPackageProject } from "./project-workflow-scope.ts";
import { dirname, posix, resolve } from "node:path";
import { packageArtifactFiles, readCheckoutEpicArtifact } from "./artifact-files.ts";
import {
    PLANS_DIR_NAME,
    normalizePlanId,
    isEpicArtifactName,
    parsePlanArtifactReference,
    planArtifactReference,
    type PlanArtifactResource,
} from "./format.ts";
import { parseProjectId, type ProjectRegistry } from "@runwield/projects";

import { bindProjectPlanStore } from "./project-store-binding.ts";

export type PlanSessionArtifactKind = "plan" | "epic-artifact";

export interface RegisteredPlanSessionProject {
    projectId: string;
    registry: ProjectRegistry;
}

/** Produce the portable display alias used by legacy Plan references. */
function alias(planName: string): string {
    const name = planName.replaceAll("\\", "/");
    if (!name || name.startsWith("/") || name.split("/").some((part) => !part || part === "." || part === ".."))
        throw new Error("Invalid Plan artifact name.");
    return `${PLANS_DIR_NAME}/${name}.md`;
}

/** Resolved Plan Markdown with the paths for registration, display and relative images. */
export interface PlanSessionArtifact {
    relativePath: string;
    sessionPath: string;
    markdown: string;
    imageBaseDir: string;
}

function artifactResult(
    cwd: string,
    planName: string,
    planId: string,
    resource: PlanArtifactResource,
    markdown: string,
): PlanSessionArtifact {
    const relativePath = resource === "context.md" ? alias(planName) : `${PLANS_DIR_NAME}/${planName}/${resource}`;
    return {
        relativePath,
        sessionPath: planId ? planArtifactReference(planId, resource) : relativePath,
        markdown,
        imageBaseDir: dirname(resolve(cwd, relativePath)),
    };
}

/** Persisted Sessions may also contain ordinary file paths with the same display kind. */
function isReference(path: string, kind: PlanSessionArtifactKind): boolean {
    const normalized = posix.normalize(path.replaceAll("\\", "/"));
    return (
        normalized.startsWith(`${PLANS_DIR_NAME}/`) ||
        (normalized.startsWith("plans/") &&
            (kind === "plan" ? normalized.endsWith("/context.md") : isEpicArtifactName(posix.basename(normalized))))
    );
}

/** Resolve registration against the authoritative source, never a stale delivery copy. */
async function read(
    cwd: string,
    requestedPath: string,
    kind: PlanSessionArtifactKind,
    registration?: RegisteredPlanSessionProject,
): Promise<PlanSessionArtifact> {
    if (registration) {
        const projectId = parseProjectId(registration.projectId);
        if (!projectId) throw new Error("Project not found.");
        const run = bindProjectPlanStore(projectId, { registry: registration.registry });
        return await run((root) => readPlanSessionArtifactForCheckout(root, requestedPath, kind), "workflow-read");
    }
    return await readPlanSessionArtifactForCheckout(cwd, requestedPath, kind);
}

async function readPlanSessionArtifactForCheckout(
    cwd: string,
    requestedPath: string,
    kind: PlanSessionArtifactKind,
): Promise<PlanSessionArtifact> {
    const path = requestedPath.replaceAll("\\", "/");
    if (path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "."))
        throw new Error("Plan artifact path must be a relative Plan resource.");
    const fileName = posix.basename(path);
    const artifactName = kind === "epic-artifact" && isEpicArtifactName(fileName) ? fileName : undefined;
    if (kind === "epic-artifact" && !artifactName) throw new Error("Unknown Epic artifact.");
    const resource = artifactName ?? "context.md";
    const planId = parsePlanArtifactReference(path, resource);
    return await readLocalHomeStore(
        cwd,
        async () => {
            if (planId && currentPackageProject()) {
                const document = await checkoutPlanDocuments.readPackageDocument(planId, resource);
                return artifactResult(cwd, document.planName, planId, resource, document.body);
            }
            const catalog = await checkoutPlanDocuments.open(cwd).catalog();
            const plan = catalog.resources.find((entry) =>
                planId
                    ? entry.planId === planId
                    : path === (artifactName ? `${PLANS_DIR_NAME}/${entry.name}/${resource}` : alias(entry.name)) ||
                      path === `plans/${entry.planId}/${resource}`,
            );
            if (!plan && planId) {
                const archived = await checkoutPlanDocuments.open(cwd).archived(planId, true);
                if (archived) {
                    const markdown = artifactName
                        ? await readCheckoutEpicArtifact(cwd, archived.name, artifactName, true)
                        : archived.body;
                    if (markdown != null) return artifactResult(cwd, archived.name, planId, resource, markdown);
                }
            }
            if (!plan) throw new Error("Plan artifact is not available in the authoritative Plan store.");
            if (!artifactName) {
                const document = await checkoutPlanDocuments.readResource(cwd, {
                    planId: plan.planId,
                    planName: plan.name,
                });
                return artifactResult(cwd, plan.name, plan.planId, resource, document.body);
            }
            let markdown: string | null | undefined;
            const owner = currentPackageProject();
            if (owner) {
                const planId = normalizePlanId(plan.planId);
                if (!planId) throw new Error("Epic artifacts require a durable Plan ID.");
                markdown = (await packageArtifactFiles(owner).read(planId, artifactName))?.body;
            } else {
                markdown = await readCheckoutEpicArtifact(cwd, plan.name, artifactName);
            }
            if (markdown == null) throw new Error("Epic artifact is not available in the authoritative Plan store.");
            return artifactResult(cwd, plan.name, plan.planId, resource, markdown);
        },
        () => {
            throw new Error("Plan artifact is not available in the authoritative Plan store.");
        },
    );
}

/** Plan artifact references and Markdown resolved through the selected Plan authority. */
export const planSessionArtifacts = { alias, isReference, read } as const;
