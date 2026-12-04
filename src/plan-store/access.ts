import { inspectLocalHomeStore } from "@runwield/plans/local-plan-owner";
import { retainLocalPlanAccess } from "@runwield/plans/checkout-access-host";

export function missingHomePlan(path: string) {
    return { kind: "not_found" as const, path };
}

import { join } from "node:path";
import { listPlanPackages } from "@runwield/plans/package-storage";
import { canonicalizeStoredPlanName } from "@runwield/plans/format";
import { getStoredPlanPath } from "../plan-store.ts";

/** A diagnostic/edit reference follows the selected storage owner even when loading the document failed. */
export async function planDocumentReference(cwd: string, reference: string): Promise<string> {
    const { name } = canonicalizeStoredPlanName(reference);
    const owner = inspectLocalHomeStore(cwd);
    if (owner.kind === "empty") return name;
    if (owner.kind !== "local") return getStoredPlanPath(cwd, name);
    const catalog = await listPlanPackages(owner.identity, true);
    const plan = catalog.packages.find((entry) => entry.metadata.name === name || entry.metadata.planId === reference);
    return plan
        ? join(plan.path, "context.md")
        : join(
              owner.identity.executionAccountHome,
              ".wld",
              "projects",
              owner.identity.projectId,
              "plans",
              name,
              "context.md",
          );
}

import { resolve } from "node:path";
import { stat, realpath } from "node:fs/promises";
import { importPlanPackages } from "./import-packages.ts";

/** A pathname is an explicit import request; a name never searches the checkout. */
export async function importLocalPlanReference(cwd: string, reference: string) {
    const store = inspectLocalHomeStore(cwd);
    if (store.kind !== "local") return undefined;
    let catalog = await listPlanPackages(store.identity, true);
    if (catalog.issues.length) throw new Error(catalog.issues[0].message);
    let plan = catalog.packages.find(
        (entry) =>
            entry.metadata.name === reference ||
            entry.metadata.planId === reference ||
            join(entry.path, "context.md") === resolve(cwd, reference),
    );
    if (!plan && reference.endsWith(".md")) {
        const canonicalReference = await realpath(resolve(cwd, reference)).catch(() => undefined);
        if (canonicalReference) {
            for (const entry of catalog.packages) {
                if ((await realpath(join(entry.path, "context.md"))) === canonicalReference) {
                    plan = entry;
                    break;
                }
            }
        }
    }
    if (!plan && reference.endsWith(".md")) {
        const path = resolve(cwd, reference);
        const info = await stat(path).catch((error) => {
            if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
            throw error;
        });
        if (info?.isFile()) {
            const imported = await importPlanPackages(store.identity, path);
            if ("message" in imported) throw new Error(imported.message);
            if (imported.planIds.length !== 1) throw new Error("Load one Plan document at a time.");
            catalog = await listPlanPackages(store.identity, true);
            plan = catalog.packages.find((entry) => entry.metadata.planId === imported.planIds[0]);
        }
    }
    if (!plan) throw new Error(`No canonical Plan named ${reference}. Import external Markdown explicitly.`);
    return {
        name: plan.metadata.name,
        access: retainLocalPlanAccess({
            identity: store.identity,
            planId: plan.metadata.planId,
            expectedRevision: plan.metadata.revision,
        }),
    };
}
