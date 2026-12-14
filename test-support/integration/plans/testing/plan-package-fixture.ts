import { projects, type ProjectStoreIdentity, type ProjectIdentity } from "@runwield/projects";
import { ok } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defineCommittedGitFixture } from "../../../git-test-fixture.ts";
import { createPlanPackage, readPlanPackage, readPlanPackageInput } from "@runwield/plans/package-storage";
import type { CreatePlanPackage, PackageInspection, LoadedPlanPackage } from "@runwield/plans/package-storage";
import type { PlanReviewOperationReference } from "@runwield/plans/checkout-plan-review";
import type { SerializedPlanReviewVersion } from "@runwield/plans/live-review";
import type {
    ReviewAnswerReference,
    SequenceReviewDecision,
    SharedPlanReviewDecision,
} from "@runwield/plans/lifecycle";

const fixture = defineCommittedGitFixture({ "README.md": "package fixture\n" });
export const documents = { "context.md": "# A Plan\n\nProse — 世界\n", "validation.md": "# Verify\n\nRun checks.\n" };
export async function packageFixture() {
    const root = await fs.realpath(await fixture.checkout());
    const admitted = await projects.checkout.admit(root);
    ok(admitted.kind === "existing");
    return { root, identity: admitted.identity, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
export function requirePackage(result: PackageInspection): LoadedPlanPackage {
    ok(result.kind === "loaded", JSON.stringify(result));
    return result;
}
export async function create(identity: ProjectIdentity, input: Partial<CreatePlanPackage> = {}) {
    return await createPlanPackage(identity, { planId: "plan-one", name: "one", documents, ...input });
}
export async function read(identity: ProjectStoreIdentity, planId = "plan-one") {
    return requirePackage(await readPlanPackage(identity, { planId }));
}
/** Read the frozen execution document accepted for this fixture Plan. */
export async function readReservedContext(identity: ProjectStoreIdentity, planId: string) {
    const plan = await read(identity, planId);
    const reservation = plan.metadata.workflow?.attempt;
    const ref = reservation?.input.inputs.find((input) => input.planId === planId);
    ok(reservation && ref, "The Plan has no reserved execution input.");
    const captured = await readPlanPackageInput(identity, ref);
    const context = captured.documents.find((document) => document.name === "context.md");
    ok(context);
    return { input: reservation.input, context: new TextDecoder().decode(context.bytes) };
}
export async function tree(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    let entries;
    try {
        entries = await fs.readdir(root, { withFileTypes: true });
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return result;
        throw error;
    }
    for (const entry of entries) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) {
            result[`${entry.name}/`] = "directory";
            for (const [child, bytes] of Object.entries(await tree(path))) result[`${entry.name}/${child}`] = bytes;
        } else if (entry.isSymbolicLink()) result[entry.name] = await fs.readlink(path);
        else result[entry.name] = (await fs.readFile(path)).toString("base64");
    }
    return result;
}
export interface DriverRequest {
    identity: ProjectIdentity;
    command:
        | "review-race"
        | "review"
        | "accept-individual-review"
        | "finish-individual-readiness"
        | "recover-accepted-review-execution"
        | "sequence-race"
        | "finalize"
        | "resume-finalize"
        | "sequence"
        | "lifecycle"
        | "execution"
        | "race-execution"
        | "recover"
        | "recover-lifecycle"
        | "metadata"
        | "document"
        | "create"
        | "rename"
        | "capture"
        | "read"
        | "input"
        | "hold"
        | "history"
        | "workflow-location"
        | "activated-workflow-location"
        | "workflow-admission"
        | "saved-workflow-admission"
        | "publish-plan-batch"
        | "inspect-pending-import"
        | "import"
        | "list"
        | "evidence";
    executionContextPath?: string;
    operationId?: string;
    acceptedIndividualReview?: {
        version: SerializedPlanReviewVersion;
        decision: SharedPlanReviewDecision;
        submission: ReviewAnswerReference;
        sessionId: string;
        retained?: boolean;
    };
    sequenceStart?: PlanReviewOperationReference;
    localSequenceReview?: { version: SerializedPlanReviewVersion; decision: SequenceReviewDecision; sessionId: string };
    barrier?: string;
    expectedRevision?: number;
    boundary?: string;
    planId?: string;
    name?: string;
    edit?: "context.md" | "validation.md" | "manual-qa.md";
    remove?: boolean;
    inputId?: string;
    selection?: string;
    mutateEvidencePath?: string;
    mutateEvidenceDestination?: string;
    mutateEvidenceText?: string;
}
export function startDriver(
    request: DriverRequest,
    entry = new URL("./plan-package-process-driver.ts", import.meta.url),
) {
    const child = spawn(process.execPath, [fileURLToPath(entry), JSON.stringify(request)], {
        cwd: request.identity.checkoutRoot,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "",
        errors = "";
    child.stdout.on("data", (chunk) => (output += chunk.toString()));
    child.stderr.on("data", (chunk) => (errors += chunk.toString()));
    const done = new Promise<{ code: number | null; output: string; errors: string }>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output, errors }));
    });
    return {
        child,
        done,
        async ready(message = "ready") {
            const deadline = Date.now() + 15000;
            while (!output.includes(message + "\n")) {
                if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline)
                    throw new Error(`Driver did not become ready: ${output} ${errors}`);
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
        },
    };
}
export async function driver(request: DriverRequest) {
    const result = await startDriver(request).done;
    return result;
}
