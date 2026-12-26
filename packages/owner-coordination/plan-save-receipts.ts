import type { PlanBodySaveResult } from "./plan-presentation-contract.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PlanInUse, planBodyHash, planRevision } from "@runwield/plan-store";
import type { Project } from "@runwield/projects";
import { atomicWriteTextFileIfAbsent, writeJsonAtomically } from "@runwield/resources/fs";
import { StaleWorkspacePlanBodyError, writeWorkspacePlanBody } from "./plan-presentation.ts";

export interface PlanBodySaveRequest {
    planId: string;
    requestId: string;
    body: string;
    expectedBodyHash: string;
    expectedRevision: string;
}

interface PlanBodySaveReceipt {
    inputHash: string;
    result: PlanBodySaveResult;
}

function hash(parts: string[]) {
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function receiptPath(project: Project, planId: string, requestId: string) {
    return join(project.path, "plan-save-receipts", `${hash([planId, requestId])}.json`);
}

async function readReceipt(file: string): Promise<PlanBodySaveReceipt | null> {
    try {
        return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

export async function readPlanBodySaveResult(project: Project, planId: string, requestId: string) {
    return (await readReceipt(receiptPath(project, planId, requestId)))?.result ?? { kind: "missing" as const };
}

export class PlanBodyReceiptConflict extends Error {
    constructor() {
        super("This save request ID was already used with different input.");
    }
}

function savedRefusal(error: Error): PlanBodySaveResult | null {
    if (error instanceof StaleWorkspacePlanBodyError) return { kind: "refused", code: "stale_revision" };
    if (error instanceof PlanInUse) return { kind: "refused", code: "writer_conflict" };
    if (error.message === "Plan not found." || error.message.startsWith("Document not found:"))
        return { kind: "refused", code: "plan_not_found" };
    if (error.message.startsWith("Cannot edit a Plan in ")) return { kind: "refused", code: "plan_unavailable" };
    return null;
}

/** Reserve before writing. After a crash, an unsettled receipt never grants another write. */
export async function saveWorkspacePlanWithReceipt(project: Project, request: PlanBodySaveRequest) {
    const { planId, requestId, body, expectedBodyHash, expectedRevision } = request;
    const inputHash = hash([expectedBodyHash, expectedRevision, body]);
    const file = receiptPath(project, planId, requestId);
    const receipt: PlanBodySaveReceipt = { inputHash, result: { kind: "unknown" } };
    try {
        await atomicWriteTextFileIfAbsent(file, JSON.stringify(receipt));
    } catch (error) {
        const existing = await readReceipt(file);
        if (!existing) throw error;
        if (existing.inputHash !== inputHash) throw new PlanBodyReceiptConflict();
        return existing.result;
    }

    let result: PlanBodySaveResult;
    try {
        const saved = await writeWorkspacePlanBody(project, planId, body, expectedBodyHash, expectedRevision, true);
        result = { kind: "saved", revision: planRevision(saved), bodyHash: planBodyHash(saved.body), status: saved.state.status };
    } catch (error) {
        const refusal = error instanceof Error ? savedRefusal(error) : null;
        if (!refusal) throw error;
        result = refusal;
    }
    writeJsonAtomically(file, { inputHash, result } satisfies PlanBodySaveReceipt);
    return result;
}
