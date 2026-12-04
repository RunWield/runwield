import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { mkdir, readFile, stat, lstat, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { PlanId } from "@runwield/plans";
import type { ControllerRecord } from "@runwield/plans/controller-state";
import {
    ProjectStoreClient,
    type ProjectStoreBinding,
    type ProjectStoreRequest,
} from "@runwield/plans/project-store-wire";
import type { WorktreeRegistryEntry } from "@runwield/project-runtime/registry-inspection";
import type { WorkflowActivity, WorkflowProgress } from "@runwield/workflow";
import { projects } from "@runwield/projects";
import { authenticatedProjectStoreRequest } from "./project-store-request.ts";
import { composedRemoteFixture } from "./composed-store-fixture.ts";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";
import { git } from "../git-test-fixture.ts";
import { read as readPlanPackage } from "../testing/plan-package-fixture.ts";
import { serveHttp } from "../http-server.ts";

test("managed import and sibling publication retain laptop ownership beside a same-ID manual owner", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            const personal: { path: string; markdown: string } = JSON.parse(await fixture.run("manual-seed"));
            const before = await readFile(personal.path, "utf8");
            const managed: { executionCwd: string; sibling: string; attemptId: string; records: string[] } = JSON.parse(
                await fixture.run("managed-deliver"),
            );
            equal(managed.records.length, 1);
            ok(managed.executionCwd.startsWith(fixture.remoteHome));
            await rejects(stat(managed.executionCwd), { code: "ENOENT" });
            ok(managed.sibling.includes("Laptop sibling sentinel"));
            equal(await git(fixture.upstream, ["show", "main:managed-sentinel"]), "Delivered sentinel");
            equal(await readFile(personal.path, "utf8"), before);
            const reconnected: { markdown: string } = JSON.parse(await fixture.run("managed-read"));
            ok(reconnected.markdown.includes("Laptop sibling sentinel"));
            await fixture.disconnect();
            const delivered: { records: string[] } = JSON.parse(await fixture.run("manual-deliver"));
            equal(delivered.records.length, 1);
            equal(await git(fixture.upstream, ["show", "main:manual-sentinel"]), "Delivered sentinel");
            const manual: { markdown: string } = JSON.parse(await fixture.run("manual-read"));
            ok(manual.markdown.includes("Remote personal decoy"));
            equal(await readFile(personal.path, "utf8"), before);
            for (const path of [".wld/internal", ".wld/plans"])
                await rejects(lstat(join(fixture.root, path)), { code: "ENOENT" });
        } finally {
            await fixture.cleanup();
        }
    }));

test("a managed write repairs the local Git identity before opening its operation journal", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            // The server retains its admission. The next process must repair local identity from the legacy marker.
            const admitted = await fetch(`${fixture.endpoint}/project-store/admit`, {
                method: "POST",
                headers: fixture.headers,
            });
            equal(admitted.status, 200);
            const checkout = projects.checkout.inspect(fixture.root);
            ok(checkout.kind === "existing");
            const { projectId, repositoryId, checkoutId } = checkout.identity;
            const marker = join(fixture.root, ".wld-project.json");
            const checkoutIdentity = join(
                await git(fixture.root, ["rev-parse", "--absolute-git-dir"]),
                "runwield-checkout-id",
            );
            await writeFile(
                marker,
                JSON.stringify({ format: "runwield-project", version: 1, projectId, repositoryId, checkoutId }),
            );
            await rm(checkoutIdentity);

            ok(await fixture.run("managed-author"));
            equal((await readFile(checkoutIdentity, "utf8")).trim(), checkoutId);
            await rejects(lstat(marker), { code: "ENOENT" });
        } finally {
            await fixture.cleanup();
        }
    }));

test("a managed store handle rejects an in-flight read after the host reconnects", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            ok(await fixture.run("managed-author"));
            await fixture.run("managed-connection-reopen");
        } finally {
            await fixture.cleanup();
        }
    }));

test("managed in-place publication scope ignores a matching stale Git registry row", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-in-place-publication-scope");
        } finally {
            await fixture.cleanup();
        }
    }));

test("managed Git publication refuses a missing registry row before running the callback", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-publication-missing-registry-row");
        } finally {
            await fixture.cleanup();
        }
    }));

interface ManagedWorkflowSeed {
    planId: PlanId;
    attemptId: string;
    registryPath: string;
}

test("managed Workflow reads owner-checked reservations and preserves requested activity order", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            const first: ManagedWorkflowSeed = JSON.parse(
                await fixture.run("managed-recovery-seed", undefined, { preferredName: "first" }),
            );
            const second: ManagedWorkflowSeed = JSON.parse(
                await fixture.run("managed-recovery-seed", undefined, { preferredName: "second" }),
            );
            const descending = [first, second].sort((a, b) => b.planId.localeCompare(a.planId));
            const planIds = descending.map((entry) => entry.planId);
            const binding: ProjectStoreBinding = await (
                await fetch(`${fixture.endpoint}/project-store/inspect`, { method: "POST", headers: fixture.headers })
            ).json();
            const client = new ProjectStoreClient(
                authenticatedProjectStoreRequest(fixture.endpoint, fixture.input.connection.credential),
                binding,
            );
            const batch = () => client.execute({ kind: "read-workflow-attempts", planIds });
            const before = await readFile(first.registryPath, "utf8");
            const observation: { progress: WorkflowProgress; activity: [PlanId, WorkflowActivity][] } = JSON.parse(
                await fixture.withoutSsh(() =>
                    fixture.run("managed-workflow-observe", undefined, { planId: first.planId, planIds }),
                ),
            );
            equal(observation.progress.attemptId, first.attemptId);
            equal(observation.progress.status, "in_progress");
            deepEqual(
                observation.activity.map(([planId, value]) => [planId, value.attemptId, value.status]),
                descending.map(({ planId, attemptId }) => [planId, attemptId, "active"]),
            );
            const { result } = await batch();
            ok("workflowAttempts" in result);
            deepEqual(
                result.workflowAttempts,
                descending.map(({ planId, attemptId }) => ({ planId, attemptId, repositoryRoot: fixture.root })),
            );

            const owner = projects.home.inspect(binding.projectId, binding.repositoryId);
            const { metadata, path } = await readPlanPackage(owner, first.planId);
            const metadataPath = join(path, "plan.wld.json");
            const attempt = metadata.workflow?.attempt;
            ok(attempt);
            equal(attempt.repositoryRoot, fixture.root);
            equal(attempt.repositoryId, binding.repositoryId);
            attempt.repositoryId = crypto.randomUUID();
            const stale = JSON.stringify(metadata);
            await writeFile(metadataPath, stale);
            await rejects(batch, /Project store request refused/);
            await rejects(
                () => fixture.run("managed-workflow-observe", undefined, { planId: first.planId, planIds }),
                /Project store request refused/,
            );
            equal(await readFile(metadataPath, "utf8"), stale);
            equal(await readFile(first.registryPath, "utf8"), before);
        } finally {
            await fixture.cleanup();
        }
    }));

test("managed Workflow rejects a retained reply for a different Plan when its document is absent", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        let proxy: ReturnType<typeof serveHttp> | undefined;
        try {
            const seed: ManagedWorkflowSeed & { original: WorktreeRegistryEntry } = JSON.parse(
                await fixture.run("managed-recovery-seed"),
            );
            const options = { planId: seed.planId };
            const checkout = projects.checkout.inspect(fixture.root, {
                context: {
                    executionAccountHome: fixture.remoteHome,
                    personalOwner: fixture.input.resources.personalOwner!,
                },
            });
            ok(checkout.kind === "existing");
            const { checkoutId, personalOwner, projectId, repositoryId } = checkout.identity;
            let attempt = seed.original;
            let retainedOwner = personalOwner.identity;
            const savedController: ControllerRecord = {
                version: 1,
                revision: 0,
                state: {},
                planId: seed.planId,
                planName: seed.original.planName,
            };
            let controller = savedController;
            const recordingRequests: ProjectStoreRequest["command"][] = [];
            proxy = serveHttp({ hostname: "127.0.0.1", port: 0, onListen() {} }, async (request) => {
                const path = new URL(request.url).pathname;
                const body = await request.text();
                const submitted: ProjectStoreRequest | undefined =
                    path === "/project-store" ? JSON.parse(body) : undefined;
                if (submitted?.command.kind === "read-workflow-attempts") {
                    return Response.json({
                        binding: submitted.binding,
                        result: {
                            workflowAttempts: [
                                {
                                    planId: seed.planId,
                                    attemptId: seed.attemptId,
                                    retainedCheckoutId: checkoutId,
                                },
                            ],
                        },
                    });
                }
                if (submitted?.command.kind === "read-retained-recording") {
                    recordingRequests.push(submitted.command);
                    return new Response("The retained attempt has no confirmed delivery proof.", { status: 409 });
                }
                if (submitted?.command.kind === "read-retained-execution") {
                    return Response.json({
                        binding: submitted.binding,
                        result: {
                            retainedExecution: {
                                projectId,
                                repositoryId,
                                checkoutId,
                                personalOwner: retainedOwner,
                                planId: seed.planId,
                                planName: seed.original.planName,
                                attempt,
                                controller,
                            },
                        },
                    });
                }
                return await fetch(`${fixture.endpoint}${path}`, {
                    method: request.method,
                    headers: request.headers,
                    body: body || undefined,
                });
            });
            const before = await readFile(seed.registryPath, "utf8");
            await rejects(stat(join(seed.original.path, "docs", "plans", `${seed.original.planName}.md`)), {
                code: "ENOENT",
            });
            const port = proxy.addr.port;
            const observe = () => fixture.run("managed-workflow-observe", port, options);
            const valid: { progress?: WorkflowProgress } = JSON.parse(await observe());
            equal(valid.progress, undefined);
            attempt = { ...seed.original, planId: "foreign-plan" };
            await rejects(observe, /Retained workflow evidence belongs to a different Plan/);
            attempt = { ...seed.original, id: "foreign-attempt" };
            await rejects(observe, /Invalid retained execution reply/);
            attempt = seed.original;
            controller = { ...savedController, planId: "foreign-controller-plan" };
            await rejects(observe, /Retained workflow evidence belongs to a different Plan/);
            controller = { ...savedController, planName: "foreign-controller-name" };
            await rejects(observe, /Retained workflow evidence belongs to a different Plan/);
            controller = savedController;
            retainedOwner = "foreign-owner";
            await rejects(observe, /Retained workflow belongs to a different execution checkout/);
            equal(await readFile(seed.registryPath, "utf8"), before);

            retainedOwner = personalOwner.identity;
            for (const root of [fixture.root, seed.original.path]) {
                const plans = join(root, "docs", "plans");
                await mkdir(plans, { recursive: true });
                await writeFile(
                    join(plans, `${seed.original.planName}.md`),
                    `---\nplanId: ${seed.planId}\nclassification: PLANNED_CHANGE\nstatus: verified\n---\n# Retained Plan\n`,
                );
            }
            const backfill = JSON.parse(await fixture.run("managed-retained-backfill", port, options));
            equal(backfill.eligible[0]?.route, "retry", JSON.stringify(backfill));
            equal(backfill.outcomes[0]?.status, "failed", JSON.stringify(backfill));
            equal(backfill.recorderCalls, 0);
            equal(backfill.outcomes[0]?.error, "Project store request refused (409); retain its operation identity.");
            deepEqual(recordingRequests, [
                {
                    kind: "read-retained-recording",
                    reference: seed.planId,
                    attemptId: seed.attemptId,
                    pendingPublication: false,
                },
            ]);
        } finally {
            await proxy?.shutdown();
            await fixture.cleanup();
        }
    }));

interface MixedEditSnapshot {
    body: string;
    revision: string;
    source: string;
}

interface MixedEditResult {
    isError?: boolean;
    content: { text: string }[];
}

for (const phase of [
    "single",
    "prepare",
    "lost",
    "validated-reply",
    "confirmed",
    "redirected",
    "added-link",
    "retargeted",
    "interrupted",
    "short-write",
]) {
    test(`managed file edit preserves its original connection and local save rules at ${phase}`, () =>
        withProcessGlobalTestLock(async () => {
            const fixture = await composedRemoteFixture();
            try {
                await fixture.run("managed-mixed-seed");
                const before: MixedEditSnapshot = JSON.parse(await fixture.run("managed-mixed-inspect"));
                await fixture.run("managed-file-edit-reconnect", undefined, phase);
                const after: MixedEditSnapshot = JSON.parse(await fixture.run("managed-mixed-inspect"));
                if (phase === "single" || phase === "prepare") {
                    equal(after.body, before.body);
                    equal(after.revision, before.revision);
                    equal(after.source, before.source);
                    return;
                }
                equal(after.body, "Updated Plan");
                if (phase === "confirmed" || phase === "validated-reply") {
                    equal(after.source, "Updated source");
                    return;
                }
                const partialSource = phase === "interrupted" ? "Updated sourcee" : "Updginal source";
                equal(after.source, phase === "interrupted" || phase === "short-write" ? partialSource : before.source);
                if (phase === "lost") {
                    await fixture.run("managed-mixed-legacy-journal");
                    await fixture.run("managed-file-edit-reconnect", undefined, "interrupted");
                }
                const recovery: MixedEditResult = JSON.parse(await fixture.run("managed-mixed-edit", undefined, phase));
                equal(recovery.isError, undefined, JSON.stringify(recovery));
                const recovered: MixedEditSnapshot = JSON.parse(await fixture.run("managed-mixed-inspect"));
                equal(recovered.body, after.body);
                equal(recovered.revision, after.revision);
                equal(recovered.source, "Updated source");
            } finally {
                await fixture.cleanup();
            }
        }));
}

for (const phase of ["interrupted", "short-write"]) {
    test(`managed file edit preserves a new partial-write pattern after ${phase}`, () =>
        withProcessGlobalTestLock(async () => {
            const fixture = await composedRemoteFixture();
            try {
                await fixture.run("managed-mixed-seed");
                await fixture.run("managed-file-edit-reconnect", undefined, phase);
                const source = join(fixture.root, "source.txt");
                const retained = await readFile(source, "utf8");
                const independent = "Updainal source";
                // Four replacement bytes and the untouched suffix also resemble an interrupted write.
                await writeFile(source, independent);
                const blocked: MixedEditResult = JSON.parse(await fixture.run("managed-mixed-edit"));
                equal(blocked.isError, true);
                equal(await readFile(source, "utf8"), independent);

                await writeFile(source, retained);
                const restored: MixedEditResult = JSON.parse(await fixture.run("managed-mixed-edit"));
                equal(restored.isError, true);
                equal(await readFile(source, "utf8"), retained);
            } finally {
                await fixture.cleanup();
            }
        }));
}

test("a managed file edit refuses an invalid partial-write checkpoint", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        const source = join(fixture.root, "source.txt");
        try {
            await fixture.run("managed-mixed-seed");
            await fixture.run("managed-file-edit-reconnect", undefined, "short-write");
            const { mtimeNs } = await stat(source, { bigint: true });
            // Keep the original digest and generation while changing the checkpoint offset.
            for (const offset of ["4", "20", "null"]) {
                await fixture.run("managed-mixed-checkpoint-offset", undefined, offset);
                const result: MixedEditResult = JSON.parse(await fixture.run("managed-mixed-edit"));
                equal(result.isError, true);
                equal(result.content[0].text, "File changed before edit: " + source);
                equal(await readFile(source, "utf8"), "Updginal source");
                equal((await stat(source, { bigint: true })).mtimeNs, mtimeNs);
            }
        } finally {
            await fixture.cleanup();
        }
    }));

test("a managed import retains its operation when the host reconnects before returning its result", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-import-reconnect");
        } finally {
            await fixture.cleanup();
        }
    }));

test("a managed import can replay after reconnecting between owner commit and acknowledgement", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-import-reconnect-after-commit");
        } finally {
            await fixture.cleanup();
        }
    }));

test("revoking a managed import while its journal lock is held preserves the operation for replay", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-import-reconnect-with-held-lock");
        } finally {
            await fixture.cleanup();
        }
    }));

test("managed CLI prune keeps its approved selection when the connection changes at the copy cleanup lock", () =>
    withProcessGlobalTestLock(async () => {
        const fixture = await composedRemoteFixture();
        try {
            await fixture.run("managed-prune-reconnect");
        } finally {
            await fixture.cleanup();
        }
    }));
