import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Project } from "@runwield/projects";
import { atomicWriteTextFileIfAbsent, writeJsonAtomically } from "@runwield/resources/fs";

export interface PlanActionReceiptKey {
    planId: string;
    requestId: string;
    sessionId?: string;
}

type ReceiptKind = "lifecycle" | "workflow";
type ReceiptLookup<Result> = { kind: "recorded"; result: Result } | { kind: "missing" } | { kind: "unknown" };

interface Receipt<Result> {
    inputHash: string;
    sessionId?: string;
    result?: Result;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function receiptPath(project: Project, kind: ReceiptKind, key: PlanActionReceiptKey) {
    return join(
        project.path,
        "plan-action-receipts",
        `${hash(JSON.stringify([kind, key.planId, key.requestId]))}.json`,
    );
}

async function readReceipt<Result>(file: string): Promise<Receipt<Result> | null> {
    try {
        return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
        throw error;
    }
}

export async function readPlanActionReceipt<Result>(
    project: Project,
    kind: ReceiptKind,
    key: PlanActionReceiptKey,
): Promise<ReceiptLookup<Result>> {
    try {
        const receipt = await readReceipt<Result>(receiptPath(project, kind, key));
        if (!receipt || (key.sessionId && key.sessionId !== receipt.sessionId)) return { kind: "missing" };
        return receipt.result === undefined ? { kind: "unknown" } : { kind: "recorded", result: receipt.result };
    } catch {
        return { kind: "unknown" };
    }
}

/** An unsettled receipt survives a lost reply or process exit and never grants a second write. */
export async function runPlanActionWithReceipt<Result>(
    project: Project,
    kind: ReceiptKind,
    key: PlanActionReceiptKey,
    input: string,
    run: () => Promise<Result>,
): Promise<Exclude<ReceiptLookup<Result>, { kind: "missing" }> | { kind: "receipt_conflict" }> {
    const file = receiptPath(project, kind, key);
    const receipt: Receipt<Result> = { inputHash: hash(input), sessionId: key.sessionId };
    try {
        await atomicWriteTextFileIfAbsent(file, JSON.stringify(receipt));
    } catch (error) {
        const existing = await readReceipt<Result>(file);
        if (!existing) throw error;
        if (existing.inputHash !== receipt.inputHash) return { kind: "receipt_conflict" };
        return existing.result === undefined ? { kind: "unknown" } : { kind: "recorded", result: existing.result };
    }
    const result = await run();
    writeJsonAtomically(file, { ...receipt, result });
    return { kind: "recorded", result };
}
