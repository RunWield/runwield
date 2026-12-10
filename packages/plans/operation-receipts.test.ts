import { deepEqual, equal, ok, rejects, throws } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { projects } from "@runwield/projects";
import { captureForegroundProcess } from "@runwield/resources/process";
import { createPlanPackage, readPlanPackage } from "./package-storage.ts";
import { normalizePlanId } from "@runwield/plan-storage-format";
import {
    type OperationOutcome,
    inspectOperationReceipt,
    operationDigest,
    operationHash,
    operationReceiptResultPath,
    readPlanReviewOperationResult,
    readSequenceOperationResult,
    readSequenceReviewOperationResult,
    retainPlanReviewOperationResult,
    retainSequenceOperationResult,
    runReceiptedOperation,
    sequenceReviewDocumentRevision,
    settleSequenceOperationResult,
} from "./operation-receipts.ts";

interface EffectFixtureReceipt {
    digest?: string;
    outcome: OperationOutcome;
}

interface EffectFixture {
    version: number;
    path: string;
    projectId: string;
    ownerId: string;
    receipt: EffectFixtureReceipt;
    beforeHash: string;
    after: string;
    afterHash: string;
}

for (const reserved of [false, true]) {
    test(`a review resumes registration ${reserved ? "after" : "before"} its guard was written`, async () => {
        const directory = await mkdtemp(join(tmpdir(), "review-registration-"));
        const operationId = randomUUID();
        const planId = randomUUID();
        const digest = operationDigest(JSON.stringify({ approvalAction: "later", planId }));
        const receipt = join(directory, "operations", `${operationId}.json`);
        const guard = join(directory, "operation-identities", `${operationId}.json`);
        const result = { approved: true, revision: "1".repeat(64) };
        try {
            await mkdir(dirname(receipt));
            await writeFile(
                receipt,
                JSON.stringify({
                    version: 1,
                    operationId,
                    digest,
                    planId,
                    registrationPending: true,
                    outcome: { operationId, status: "unstarted" },
                }),
            );
            if (reserved) {
                await mkdir(dirname(guard));
                await writeFile(guard, JSON.stringify({ digest }));
            }
            equal(inspectOperationReceipt(directory, operationId, planId).status, "unavailable");
            const unexpected = () => Promise.reject(new Error("Review should not run."));
            await rejects(
                runReceiptedOperation(directory, operationId, "2".repeat(64), planId, unexpected, true),
                /different request/,
            );
            const committed = await runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                (recovering) => {
                    equal(recovering, false);
                    equal(inspectOperationReceipt(directory, operationId, planId).status, "pending");
                    retainPlanReviewOperationResult(result);
                    return Promise.resolve({ revision: result.revision });
                },
                true,
            );
            equal(committed.status, "completed");
            deepEqual(await runReceiptedOperation(directory, operationId, digest, planId, unexpected, true), committed);
            await unlink(receipt);
            await rejects(
                runReceiptedOperation(directory, operationId, digest, planId, unexpected, true),
                /Reserved operation evidence is unavailable/,
            );
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
}

test("Sequence document revision keeps the existing displayed revision encoding", () => {
    equal(
        sequenceReviewDocumentRevision([
            { planId: "parent", revision: "parent-revision" },
            { planId: "child", revision: "child-revision" },
        ]),
        "94325ec55085571dfd14d1286bb82101c1d4ca9dc0d21433d45a3e94e81c1f33",
    );
});

test("legacy and current review receipts return only the committed decision fields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "review-result-"));
    try {
        const operationId = randomUUID();
        const planId = randomUUID();
        const revision = "1".repeat(64);
        const planAttrs = {
            status: "approved" as const,
            classification: "PLANNED_CHANGE" as const,
            executionAgent: "frontend-engineer" as const,
            collaborationRecommendation: "pair" as const,
        };
        const result = { approved: true, revision, feedback: "Preserve this annotation.", planAttrs };
        const legacyResult = {
            ...result,
            planAttrs: { ...planAttrs, summary: "Definition prose", affectedPaths: ["src/private.ts"] },
        };
        const resultPath = operationReceiptResultPath(directory, operationId, "plan-review-results");
        await runReceiptedOperation(directory, operationId, operationDigest(JSON.stringify({ planId })), planId, () => {
            retainPlanReviewOperationResult(legacyResult);
            return Promise.resolve({ revision });
        });

        deepEqual(JSON.parse(await readFile(resultPath, "utf8")), { result });
        const compact = { ...result, planId };
        deepEqual(readPlanReviewOperationResult(directory, operationId, planId), compact);
        await writeFile(resultPath, JSON.stringify({ result: legacyResult }));
        equal(readPlanReviewOperationResult(directory, operationId, planId), undefined);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

test("the Sequence result driver retains legacy JSON and replays the same decision", async () => {
    const directory = await mkdtemp(join(tmpdir(), "sequence-result-"));
    const operationId = randomUUID();
    const digest = operationDigest(JSON.stringify({ operation: "approve-sequence" }));
    const planId = normalizePlanId("sequence-one")!;
    const childPlanId = normalizePlanId("sequence-child")!;
    const result = {
        approved: true,
        revision: "1".repeat(64),
        approvalAction: "run" as const,
        feedback: "Plan valid — résumé",
        workflowOutcome: {
            outcome: "approved_execute" as const,
            planName: "sequence/child",
            triageMeta: { planId: childPlanId },
            images: [{ base64: "YXR0YWNobWVudA==", mimeType: "image/png" }],
        },
    };
    try {
        settleSequenceOperationResult(directory, "invalid");
        settleSequenceOperationResult(directory, operationId);
        await rejects(
            runReceiptedOperation(
                directory,
                operationId,
                digest,
                planId,
                () => {
                    retainSequenceOperationResult(result);
                    return Promise.reject(new Error("Interrupted after retaining the Sequence decision."));
                },
                true,
            ),
            /Interrupted after retaining/,
        );
        const resultPath = operationReceiptResultPath(directory, operationId, "sequence-review-results");
        const saved = await readFile(resultPath, "utf8");
        equal(saved, JSON.stringify({ operationId, digest, planId, result }, null, 2) + "\n");
        throws(() => readSequenceOperationResult(directory, operationId, planId), /has not committed/);

        // Old Sequence receipts had no content hash. The saved result still carries its exact operation binding.
        const receiptPath = join(directory, "operations", `${operationId}.json`);
        const { reviewResultDigest: _resultDigest, ...legacyReceipt } = JSON.parse(await readFile(receiptPath, "utf8"));
        await writeFile(receiptPath, JSON.stringify(legacyReceipt));

        await writeFile(
            resultPath,
            JSON.stringify({
                operationId,
                digest,
                planId,
                result: { ...result, planAttrs: { summary: "The former duplicate Sequence attributes" } },
            }),
        );
        settleSequenceOperationResult(directory, operationId);
        const replay = await runReceiptedOperation(
            directory,
            operationId,
            digest,
            planId,
            () => Promise.reject(new Error("A settled Sequence operation must not rerun.")),
            true,
        );
        equal(replay.status, "completed");
        equal(replay.revision, result.revision);
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        deepEqual(readSequenceReviewOperationResult(directory, operationId, planId), {
            approved: true,
            planId,
            revision: result.revision,
            feedback: result.feedback,
            approvalAction: "run",
        });

        const child = { planId: childPlanId, revision: "2".repeat(64) };
        const proof = { parentPlanId: planId, parentRevision: result.revision, childPlanName: "sequence/child", child };
        settleSequenceOperationResult(directory, operationId, { ...proof, parentRevision: "3".repeat(64) });
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        const beforeChildProof = await readFile(resultPath, "utf8");
        settleSequenceOperationResult(directory, operationId, {
            ...proof,
            child: { ...child, planId: normalizePlanId("replacement-child")! },
        });
        deepEqual(readSequenceOperationResult(directory, operationId, planId), result);
        equal(await readFile(resultPath, "utf8"), beforeChildProof);

        settleSequenceOperationResult(directory, operationId, proof);
        deepEqual(readSequenceOperationResult(directory, operationId, planId), {
            ...result,
            workflowOutcome: { ...result.workflowOutcome, approval: child },
        });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

for (const version of [1, 2] as const) {
    test(`interrupted operation effect v${version} recovers at a new mount only with matching evidence`, async () => {
        const fixture = await realpath(await mkdtemp(join(tmpdir(), "mounted-effect-")));
        try {
            const cwd = join(fixture, "checkout");
            const remoteHome = join(fixture, "remote-home");
            const first = join(fixture, "first-mount");
            const second = join(fixture, "second-mount");
            await Promise.all([mkdir(cwd), mkdir(remoteHome), mkdir(join(first, "projects"), { recursive: true })]);
            const admitted = await projects.checkout.admit(cwd);
            ok(admitted.kind === "existing");
            const owner = admitted.identity;
            const planId = randomUUID();
            const operationId = randomUUID();
            const name = "mounted-plan";
            const before = "# Original\n";
            const after = "# Saved through the old mount\n";
            const created = await createPlanPackage(owner, {
                planId,
                name,
                documents: { "context.md": before, "validation.md": "" },
            });
            const namespace = join("projects", owner.projectId);
            const original = join(owner.executionAccountHome, ".wld", namespace);
            await cp(original, join(first, namespace), { recursive: true });
            const relativePath = `${name}/context.md`;
            const document = (mount: string) => join(mount, namespace, "plans", relativePath);
            const internal = (mount: string) => join(mount, namespace, "internal", "plan-packages");
            const effect = (mount: string) => join(internal(mount), "operation-effect.json");
            const receipt = (mount: string) => join(internal(mount), "operations", `${operationId}.json`);
            const guard = (mount: string) => join(internal(mount), "operation-identities", `${operationId}.json`);
            const run = (mount: string, mode: "start" | "interrupt-cleanup" | "recover" | "retry") => {
                const source = `
                    import { configureRemotePersonalResources } from "@runwield/resources/personal";
                    import { mock } from "bun:test";
                    import fs from "node:fs";
                    configureRemotePersonalResources(${JSON.stringify({
                        globalRoot: mount,
                        personalOwner: { kind: "managed-remote", identity: owner.personalOwner.identity },
                    })});
                    const mode = ${JSON.stringify(mode)};
                    if (mode === "start" || mode === "interrupt-cleanup") {
                        const rename = fs.renameSync;
                        const unlink = fs.unlinkSync;
                        mock.module("node:fs", () => ({
                            ...fs,
                            renameSync(from, to) {
                                if (mode === "start" && to === ${JSON.stringify(document(mount))}) process.exit(86);
                                return rename(from, to);
                            },
                            unlinkSync(path) {
                                if (mode === "interrupt-cleanup" && path === ${JSON.stringify(effect(mount))})
                                    process.exit(87);
                                return unlink(path);
                            },
                            default: fs,
                        }));
                    }
                    const { projects: remoteProjects } = await import("@runwield/projects");
                    const { runReceiptedOperation, planOperationReceiptDirectory } =
                        await import("./packages/plans/operation-receipts.ts");
                    const { recoverPlanPackages, savePlanPackageDocument } = await import("@runwield/plans/package-storage");
                    const owner = await remoteProjects.checkout.admit(${JSON.stringify(cwd)});
                    if (owner.kind !== "existing") throw new Error(owner.message);
                    if (mode === "start" || mode === "retry") {
                        const outcome = await runReceiptedOperation(
                            planOperationReceiptDirectory(owner.identity),
                            ${JSON.stringify(operationId)},
                            ${JSON.stringify(operationHash(after))},
                            ${JSON.stringify(planId)},
                            () => {
                                if (mode === "retry") throw new Error("The completed operation ran again.");
                                return savePlanPackageDocument(
                                    owner.identity,
                                    ${JSON.stringify(planId)},
                                    "context.md",
                                    ${JSON.stringify(operationHash(before))},
                                    ${JSON.stringify(after)},
                                );
                            },
                        );
                        console.log(JSON.stringify(outcome));
                    } else await recoverPlanPackages(owner.identity);
                `;
                return captureForegroundProcess(process.execPath, {
                    args: ["-e", source],
                    cwd: new URL("../..", import.meta.url).pathname,
                    env: { ...process.env, HOME: remoteHome, WLD_TEST_SANDBOX_HOME: remoteHome },
                });
            };
            const interrupted = await run(first, "start");
            equal(interrupted.code, 86, new TextDecoder().decode(interrupted.stderr));
            const saved: EffectFixture = JSON.parse(await readFile(effect(first), "utf8"));
            equal(saved.version, 2);
            equal(saved.path, relativePath);
            equal(saved.projectId, owner.projectId);
            equal(saved.ownerId, operationHash(owner.personalOwner.identity));
            if (version === 1) {
                const oldPath = join(original, "plans", relativePath);
                await writeFile(
                    effect(first),
                    JSON.stringify({
                        version: 1,
                        path: oldPath,
                        identityPath: join(dirname(oldPath), "plan.wld.json"),
                        targetPlanId: planId,
                        receipt: saved.receipt,
                        beforeHash: saved.beforeHash,
                        after: saved.after,
                        afterHash: saved.afterHash,
                    }),
                );
            }
            await rename(first, second);
            const pending = await readFile(effect(second), "utf8");
            const pendingEffect: EffectFixture = JSON.parse(pending);
            const rejected = async (patch: Partial<EffectFixture>, reason: RegExp, expectedDocument = before) => {
                const retained = await readFile(receipt(second), "utf8");
                const reserved = await readFile(guard(second), "utf8");
                const altered = JSON.stringify({ ...pendingEffect, ...patch });
                await writeFile(effect(second), altered);
                const result = await run(second, "recover");
                equal(result.success, false);
                ok(reason.test(new TextDecoder().decode(result.stderr)));
                equal(await readFile(effect(second), "utf8"), altered);
                equal(await readFile(document(second), "utf8"), expectedDocument);
                equal(await readFile(receipt(second), "utf8"), retained);
                equal(await readFile(guard(second), "utf8"), reserved);
                await writeFile(effect(second), pending);
            };
            await rejected({ after: "# Unverified changed effect\n" }, /evidence is corrupt/);
            for (const digest of [undefined, ""]) {
                await rejected({ receipt: { ...saved.receipt, digest } }, /identity evidence is unavailable/);
            }
            await rejected(
                {
                    receipt: {
                        ...saved.receipt,
                        outcome: {
                            ...saved.receipt.outcome,
                            snapshotId: randomUUID(),
                            snapshotDigest: "invalid",
                            attemptId: randomUUID(),
                        },
                    },
                },
                /effect receipt is contradictory/,
            );
            if (version === 1)
                await rejected(
                    { path: join(fixture, "unrelated", namespace, "plans", relativePath) },
                    /leaves its personal Project/,
                );
            else await rejected({ ownerId: operationHash("unrelated-owner") }, /another personal Project/);

            await writeFile(document(second), "# Newer owner contents\n");
            const changed = await run(second, "recover");
            equal(changed.success, false);
            ok(new TextDecoder().decode(changed.stderr).includes("conflicts with the owner document"));
            equal(await readFile(effect(second), "utf8"), pending);
            equal(await readFile(document(second), "utf8"), "# Newer owner contents\n");
            await writeFile(document(second), before);

            const interruptedCleanup = await run(second, "interrupt-cleanup");
            equal(interruptedCleanup.code, 87, new TextDecoder().decode(interruptedCleanup.stderr));
            const completedReceipt = await readFile(receipt(second), "utf8");
            deepEqual(JSON.parse(completedReceipt), saved.receipt);
            equal(saved.receipt.outcome.status, "completed");
            await rejected(
                { receipt: { ...saved.receipt, outcome: { ...saved.receipt.outcome, revision: "0".repeat(64) } } },
                /conflicts with the completed receipt/,
                after,
            );

            const recovered = await run(second, "recover");
            equal(recovered.success, true, new TextDecoder().decode(recovered.stderr));
            equal(await readFile(document(second), "utf8"), after);
            equal(await readFile(receipt(second), "utf8"), completedReceipt);
            await rejects(readFile(effect(second)), { code: "ENOENT" });
            const replayed = await run(second, "retry");
            equal(replayed.success, true, new TextDecoder().decode(replayed.stderr));
            deepEqual(JSON.parse(new TextDecoder().decode(replayed.stdout)), saved.receipt.outcome);
            const local = await readPlanPackage(owner, { planId });
            ok(local.kind === "loaded");
            equal(local.metadata.planId, created.metadata.planId);
            equal(await readFile(join(original, "plans", relativePath), "utf8"), before);
        } finally {
            await rm(fixture, { recursive: true, force: true });
        }
    });
}
