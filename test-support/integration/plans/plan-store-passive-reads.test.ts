import { checkoutWorkflowPreparation } from "@runwield/plans/checkout-workflow-preparation";
import { checkoutPlanStore } from "@runwield/plans/checkout-plan-store";
import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { withRetainedPlanFixture } from "../../../src/shared/testing/retained-plan-fixture.ts";
import { test } from "node:test";
import { deepStrictEqual, strictEqual, rejects, throws, ok } from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { withProcessGlobalTestLock } from "../../../src/testing/process-global-lock.ts";
import { dirname, join } from "node:path";
import { getPlanDocumentRoot } from "@runwield/plans/checkout-plan-read";
import {
    normalizePlanId,
    parsePlanTextStrict,
    planArtifactReference,
    PlanFrontMatterParseError,
} from "@runwield/plans/format";
import { projects } from "@runwield/projects";
import { getOwnerCoordinationDatabasePath } from "@runwield/resources/owner-database";
import { PlanNotFoundError } from "@runwield/plans/store";

import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { defineGitFixture, git } from "../../../src/shared/git-test-fixture.ts";
import {
    enterProjectRuntime,
    resolveProjectRuntimeLayout,
    ProjectRuntimeEntryRefusedError,
    WORKFLOW_DETAILS_PENDING,
} from "@runwield/project-runtime/layout";
import { inspectControllerView, writeControllerState } from "@runwield/plans/workflow-controller";
import { findTargetBranchPlan, loadTargetPlan } from "@runwield/plans/project-plan-catalog";

function document(id: string, extra = "", body = "# Plan\n\nRésumé 世界 🧭\n") {
    return `---\n${id ? `planId: ${id}\n` : ""}classification: FEATURE\nstatus: ready_for_work\n${extra}---\n${body}`;
}

async function writeDocument(root: string, name: string, markdown: string) {
    const path = join(root, "docs/plans", `${name}.md`);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, markdown);
    return path;
}

// Include Git storage and sandboxed runtime storage, not just document bytes.
async function tree(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) {
            result[`${entry.name}/`] = "directory";
            for (const [child, bytes] of Object.entries(await tree(path))) result[`${entry.name}/${child}`] = bytes;
        } else if (entry.isFile()) result[entry.name] = (await readFile(path)).toString("base64");
    }
    return result;
}

async function snapshot(root: string) {
    return { project: await tree(root), runtime: await tree(getRunWieldRuntimeDir(root)) };
}

const fixture = defineGitFixture(async (root) => {
    await writeDocument(root, "ordinary", document("ordinary-id"));
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "base"]);
    await git(root, ["switch", "-c", "target"]);
    await writeDocument(root, "epic/01-child", document("child-id", "parentPlan: epic\norder: 1\n"));
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "target child"]);
    await git(root, ["switch", "main"]);
    await writeDocument(
        root,
        "epic",
        "---\nplanId: epic-id\nclassification: PROJECT\ntargetBranch: target\n---\n# Epic\n",
    );
});

test("opening a fresh checkout is passive and authoring admission opens its local owner", async () => {
    const root = await fixture.checkout();
    try {
        const before = await snapshot(root);
        const personalRuntime = dirname(getOwnerCoordinationDatabasePath());
        const beforeOwner = await tree(personalRuntime);
        const inspection = projects.checkout.inspect(root);
        strictEqual(checkoutPlanStore.open(root), undefined);
        deepStrictEqual(projects.checkout.inspect(root), inspection);
        deepStrictEqual(await snapshot(root), before);
        deepStrictEqual(await tree(personalRuntime), beforeOwner);

        const admitted = await checkoutPlanStore.admit(root);
        const reopened = checkoutPlanStore.open(root);
        ok(reopened);
        strictEqual(reopened.projectId, admitted.projectId);
        const plan = await admitted.author({ planName: "canonical-proposal", contextMarkdown: "# Canonical\n" });
        deepStrictEqual(await reopened.read(plan.planId), plan);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("fresh catalog ignores unimported checkout documents and creates no runtime", async () => {
    const root = await fixture.checkout();
    try {
        await writeDocument(root, "unadopted", document(""));
        const before = await snapshot(root);
        const reader = checkoutPlanDocuments.open(root);
        deepStrictEqual(await reader.selectable(), []);
        strictEqual(await reader.load("ordinary"), null);
        strictEqual((await reader.strict("ordinary")).kind, "not_found");
        const plans = await reader.resources();
        const unadopted = plans.find((plan) => plan.name === "unadopted");
        strictEqual("readAvailability" in (unadopted?.attrs || {}), false);
        strictEqual(unadopted, undefined);
        deepStrictEqual(plans, []);
        deepStrictEqual(await snapshot(root), before);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("pending runtime ignores checkout documents without projecting workflow truth or adopting storage", async () => {
    const root = await fixture.checkout();
    try {
        const legacy = join(getRunWieldRuntimeDir(root), "controller/plans");
        await mkdir(legacy, { recursive: true });
        await writeFile(
            join(legacy, "name%3Aordinary.json"),
            JSON.stringify({
                version: 1,
                revision: 1,
                planName: "ordinary",
                state: { executionReport: "legacy report" },
            }),
        );
        await writeFile(join(legacy, "name%3Aordinary.json.lock"), "");
        await writeDocument(root, "ordinary", document("ordinary-id", "executionMode: worktree\nworktreeId: stale\n"));
        const before = await snapshot(root);
        const plans = await checkoutPlanDocuments.open(root).resources();
        const ordinary = plans.find((plan) => plan.name === "ordinary");
        strictEqual(ordinary, undefined);
        deepStrictEqual(plans, []);
        strictEqual(await checkoutPlanDocuments.open(root).load("ordinary"), null);
        deepStrictEqual(await checkoutPlanDocuments.open(root).archives(), []);
        deepStrictEqual(await checkoutPlanDocuments.open(root).list(), []);
        deepStrictEqual(await snapshot(root), before);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("legacy document controller hints are not imported by canonical reads", async () => {
    const root = await fixture.checkout();
    try {
        await enterProjectRuntime(root);
        await writeDocument(root, "ordinary", document("ordinary-id", "executionReport: legacy report\n"));
        const before = await snapshot(root);
        const plan = await checkoutPlanDocuments.open(root).load("ordinary");
        strictEqual(plan, null);
        deepStrictEqual(await checkoutPlanDocuments.open(root).resources(), []);
        deepStrictEqual(await snapshot(root), before);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("blocked catalog preserves the specific runtime refusal rather than dropping documents", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const layout = await enterProjectRuntime(root);
            await writeFile(layout.primary.layoutMarkerPath, JSON.stringify({ version: 999 }));
            await rejects(() => checkoutPlanDocuments.open(root).load("ordinary"), ProjectRuntimeEntryRefusedError);
            await rejects(() => checkoutPlanDocuments.open(root).list(), ProjectRuntimeEntryRefusedError);
            await rejects(() => checkoutPlanDocuments.open(root).resources(), /newer/);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("target snapshot identity and body reads use local Git bytes without filesystem hydration", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["remote", "add", "origin", `${root}-unavailable.git`]);
            const before = await snapshot(root);
            const resource = await checkoutPlanDocuments.open(root).byId("child-id");
            const commit = await git(root, ["rev-parse", "target"]);
            strictEqual(resource.path, `${commit}:docs/plans/epic/01-child.md`);
            strictEqual(resource.body.includes("Résumé 世界 🧭"), true);
            const body = await checkoutPlanDocuments.open(root).bodyById("child-id");
            strictEqual(body.markdown, resource.markdown);
            strictEqual(body.body, resource.body);
            ok(body.bodyHash);
            throws(() => getPlanDocumentRoot(resource.path), /not a writable document/);
            throws(() => getPlanDocumentRoot("HEAD:docs/plans/ordinary.md"), /not a writable document/);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("retained checkout lookups preserve filename suffixes and literal Plan directory prefixes", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            for (const [name, planId] of [
                ["release", "release-id"],
                ["release.md", "release-md-id"],
                ["docs/plans/release", "nested-release-id"],
            ]) {
                await writeDocument(root, name, document(planId, "", `# ${planId}\n`));
            }
            await git(root, ["add", "docs/plans"]);
            await git(root, ["commit", "-m", "Store distinct Plan filenames"]);
            await git(root, ["branch", "release-target"]);
            const before = await snapshot(root);
            for (const [reference, planId] of [
                ["release.md", "release-id"],
                ["release.md.md", "release-md-id"],
                ["docs/plans/release.md.md", "release-md-id"],
                ["docs/plans/docs/plans/release.md", "nested-release-id"],
            ]) {
                for (const plan of [
                    await checkoutPlanDocuments.open(root).load(reference),
                    await findTargetBranchPlan(root, "main", reference),
                    await findTargetBranchPlan(root, "release-target", reference),
                ]) {
                    strictEqual(plan?.attrs.planId, planId);
                    strictEqual(plan?.body, `# ${planId}\n`);
                }
            }
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("the bound retained store reads target-only Plans and requires their exact legacy ID", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["remote", "add", "origin", `${root}-unavailable.git`]);
            await writeDocument(root, "older", document(""));
            await writeDocument(root, "first-prefixed", document("01-prefixed-id", "", "# First prefixed\n"));
            strictEqual((await checkoutPlanDocuments.open(root).byId("prefixed-id")).planId, "01-prefixed-id");
            await writeDocument(root, "second-prefixed", document("02-prefixed-id", "", "# Second prefixed\n"));
            const store = checkoutPlanStore.open(root);
            ok(store);
            const childId = normalizePlanId("child-id");
            const firstId = normalizePlanId("01-prefixed-id");
            const secondId = normalizePlanId("02-prefixed-id");
            const alias = normalizePlanId("prefixed-id");
            ok(childId && firstId && secondId && alias);

            const before = await snapshot(root);
            const catalog = await store.list();
            strictEqual(catalog.resources.find(({ name }) => name === "older")?.planId, "");
            const child = await store.read(childId);
            strictEqual(child.relativePath, "docs/plans/epic/01-child.md");
            ok(child.body.includes("Résumé 世界 🧭"));
            const listed = catalog.resources.find(({ planId }) => planId === childId);
            strictEqual(listed?.revision, child.revision);
            strictEqual(listed?.body, child.body);
            const first = await store.read(firstId);
            const second = await store.read(secondId);
            deepStrictEqual([first.planId, first.body], [firstId, "# First prefixed\n"]);
            deepStrictEqual([second.planId, second.body], [secondId, "# Second prefixed\n"]);
            await rejects(() => store.read(alias), PlanNotFoundError);
            await rejects(
                () => checkoutPlanDocuments.open(root).byId(alias),
                /Duplicate planId values found for prefixed-id/,
            );
            deepStrictEqual(await snapshot(root), before);

            await writeDocument(root, "broken", "---\nplanId: [\n---\n# Broken\n");
            const withBroken = await snapshot(root);
            const display = await store.list();
            ok(display.resources.some(({ planId }) => planId === childId));
            deepStrictEqual(
                display.diagnostics.map(({ name, kind }) => [name, kind]),
                [["broken", "malformed"]],
            );
            await rejects(() => store.read(childId), PlanFrontMatterParseError);
            deepStrictEqual(await snapshot(root), withBroken);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("target snapshots use the same strict full-text parser as local Plans", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const markdown = `${document("broken-id")}\n<<<<<<< unresolved\n`;
            await writeDocument(root, "broken", markdown);
            await git(root, ["add", "."]);
            await git(root, ["commit", "-m", "malformed document"]);
            const commit = await git(root, ["rev-parse", "HEAD"]);
            const parsed = await parsePlanTextStrict(markdown, `${commit}:docs/plans/broken.md`);
            strictEqual(parsed.kind, "malformed");
            const before = await snapshot(root);
            await rejects(() => loadTargetPlan(root, "broken", commit), /unresolved merge conflict markers/);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("durable publication receipts still project completion without remote verification", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["remote", "add", "origin", `${root}-unavailable.git`]);
            await writeControllerState(
                root,
                { planName: "ordinary", planId: "ordinary-id" },
                {
                    publicationReceipt: {
                        validatedCommit: "a".repeat(40),
                        publishedCommit: "b".repeat(40),
                        targetBranch: "main",
                    },
                },
            );
            const before = await snapshot(root);
            const plan = await checkoutPlanDocuments.open(root).load("ordinary");
            strictEqual(plan?.attrs.status, "verified");
            strictEqual(plan?.readAvailability?.kind, "ready");
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("passive resources keep archive exclusion and reject duplicate identities", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await writeDocument(root, "archived/old", document("ordinary-id"));
            strictEqual(
                (await checkoutPlanDocuments.open(root).resources()).some((plan) => plan.name === "archived/old"),
                false,
            );
            await writeDocument(root, "duplicate", document("ordinary-id"));
            const before = await snapshot(root);
            await rejects(() => checkoutPlanDocuments.open(root).resources(), /Duplicate planId/);
            const store = checkoutPlanStore.open(root);
            const ordinaryId = normalizePlanId("ordinary-id");
            ok(store && ordinaryId);
            await rejects(() => store.read(ordinaryId), /Duplicate planId values found/);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("target loading works when temporary filesystem allocation is unavailable", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await withProcessGlobalTestLock(async () => {
                const previous = process.env.TMPDIR;
                const before = await snapshot(root);
                try {
                    process.env.TMPDIR = join(root, "missing", "temporary");
                    const commit = await git(root, ["rev-parse", "target"]);
                    const plan = await loadTargetPlan(root, "epic/01-child", commit);
                    strictEqual(plan?.attrs.planId, "child-id");
                    deepStrictEqual(await snapshot(root), before);
                } finally {
                    if (previous === undefined) delete process.env.TMPDIR;
                    else process.env.TMPDIR = previous;
                }
            });
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("legacy validated documents need lifecycle reconciliation instead of read-time publication proof", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await writeDocument(
                root,
                "ordinary",
                document("ordinary-id", "targetBranch: main\n").replace("status: ready_for_work", "status: validated"),
            );
            await git(root, ["add", "."]);
            await git(root, ["commit", "-m", "legacy validated document on target"]);
            const before = await snapshot(root);
            const plan = await checkoutPlanDocuments.open(root).load("ordinary");
            strictEqual(plan?.attrs.status, "reviewed");
            strictEqual(plan?.attrs.publicationReceipt, undefined);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("pending archived catalogs retain local documents with their read availability", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            const id = normalizePlanId("old-id")!;
            const body = "# Plan\n\nRésumé 世界 🧭\n";
            await writeDocument(root, "archived/old", document(id, "validationCiAttempts: 2\n", body));
            const legacy = resolveProjectRuntimeLayout(root).primary.controllerPlansDir;
            await mkdir(legacy, { recursive: true });
            await writeFile(
                join(legacy, "name%3Aold.json"),
                JSON.stringify({ version: 1, revision: 1, planName: "old", state: {} }),
            );
            const before = await snapshot(root);
            const archived = await checkoutPlanDocuments.open(root).archives();
            strictEqual(archived.length, 1);
            strictEqual(archived[0].readAvailability?.kind, "pending");
            strictEqual((await checkoutPlanDocuments.open(root).archived("old"))?.readAvailability?.kind, "pending");
            const store = checkoutPlanStore.open(root)!;
            const bound = await store.readArchived(id);
            const { name, planId, relativePath, readAvailability } = bound;
            deepStrictEqual(
                { name, planId, relativePath, body: bound.body, readAvailability },
                {
                    name: "old",
                    planId: id,
                    relativePath: planArtifactReference(id),
                    body,
                    readAvailability: { kind: "pending", message: WORKFLOW_DETAILS_PENDING },
                },
            );
            await rejects(store.readArchived(normalizePlanId("missing-id")!), PlanNotFoundError);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("missing local target evidence keeps the Epic visible with pending availability", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await git(root, ["branch", "-D", "target"]);
            const before = await snapshot(root);
            const plans = await checkoutPlanDocuments.open(root).resources();
            const epic = plans.find((plan) => plan.name === "epic");
            ok(epic);
            strictEqual(epic.readAvailability?.kind, "pending");
            ok(epic.readAvailability?.message?.includes("Workflow details pending"));
            ok(epic.readAvailability?.message?.includes("target"));
            strictEqual(plans.find((plan) => plan.name === "ordinary")?.readAvailability?.kind, "ready");
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const conflict of ["live-attempt", "candidate", "target", "delivery-candidate", "delivery-target"]) {
    test(`historical receipt does not complete a Plan with a different ${conflict}`, async () => {
        const root = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const { addEntry } = await import("@runwield/project-runtime/test-fixtures");
                const receipt = {
                    validatedCommit: "a".repeat(40),
                    publishedCommit: "b".repeat(40),
                    targetBranch: "main",
                };
                const extra =
                    conflict === "candidate"
                        ? `validatedCommit: ${"c".repeat(40)}\n`
                        : conflict === "target"
                          ? "targetBranch: release\n"
                          : "";
                await writeDocument(root, "ordinary", document("ordinary-id", extra));
                await writeControllerState(
                    root,
                    { planName: "ordinary", planId: "ordinary-id" },
                    {
                        publicationReceipt: receipt,
                        ...(conflict.startsWith("delivery-")
                            ? {
                                  deliveryEvidence: {
                                      version: 1,
                                      mode: "worktree_merge",
                                      executionCommit:
                                          conflict === "delivery-candidate" ? "c".repeat(40) : receipt.validatedCommit,
                                      targetBranch: conflict === "delivery-target" ? "release" : "main",
                                      targetHeadBeforeMerge: "d".repeat(40),
                                  },
                              }
                            : {}),
                    },
                );
                if (conflict === "live-attempt") {
                    const path = join(root, "execution");
                    await git(root, ["worktree", "add", "-b", "execution", path]);
                    await addEntry(root, {
                        id: "new-attempt",
                        planId: "ordinary-id",
                        planName: "ordinary",
                        path,
                        branch: "execution",
                        baseBranch: "main",
                        baseRef: "main",
                        baseCommit: await git(root, ["rev-parse", "HEAD"]),
                        status: "active",
                        createdAt: "now",
                        updatedAt: "now",
                    });
                }
                const before = await snapshot(root);
                const plan = await checkoutPlanDocuments.open(root).load("ordinary");
                strictEqual(plan?.attrs.status, "ready_for_work");
                deepStrictEqual(plan?.attrs.publicationReceipt, receipt, "historical receipt must remain saved");
                deepStrictEqual(await snapshot(root), before);
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

for (const invalid of ["directory", "foreign-repository", "symlink", "document-symlink"]) {
    test(`registered ${invalid} cannot supply Plan authority or expose a stale primary document`, async () => {
        const root = await fixture.checkout();
        const foreign = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const { addEntry } = await import("@runwield/project-runtime/test-fixtures");

                const { symlink } = await import("node:fs/promises");
                const { RegisteredPlanDocumentUnavailableError } = await import("@runwield/plans/store-errors");
                await enterProjectRuntime(root);
                let path = join(root, "unattached");
                if (invalid === "foreign-repository") path = foreign;
                else if (invalid === "symlink") await symlink(foreign, path);
                else if (invalid === "document-symlink") {
                    await git(root, ["worktree", "add", "-b", "registered", path]);
                    await rm(join(path, "docs/plans/ordinary.md"));
                    await symlink(join(foreign, "docs/plans/ordinary.md"), join(path, "docs/plans/ordinary.md"));
                } else await writeDocument(path, "ordinary", document("ordinary-id", "", "# Unauthorized bytes\n"));
                await addEntry(root, {
                    id: "invalid",
                    planId: "ordinary-id",
                    planName: "ordinary",
                    path,
                    branch: "registered",
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit: await git(root, ["rev-parse", "HEAD"]),
                    status: "active",
                    createdAt: "now",
                    updatedAt: "now",
                });
                strictEqual(
                    (await checkoutPlanDocuments.open(root).list()).some((plan) => plan.name === "ordinary"),
                    false,
                );
                ok(
                    (await checkoutPlanDocuments.open(root).list()).some((plan) => plan.name === "epic"),
                    "healthy Plans must remain available",
                );
                await rejects(
                    () => checkoutPlanLocations.inspect(root, "ordinary"),
                    RegisteredPlanDocumentUnavailableError,
                );
                await rejects(
                    () => checkoutWorkflowPreparation.prepareController(root, "ordinary"),
                    RegisteredPlanDocumentUnavailableError,
                );
                await rejects(() =>
                    checkoutPlanDocuments.assertReadableResource(root, {
                        path: join(path, "docs/plans/ordinary.md"),
                        planName: "ordinary",
                    }),
                );
            });
        } finally {
            await rm(root, { recursive: true, force: true });
            await rm(foreign, { recursive: true, force: true });
        }
    });
}

test("legacy validated metadata cannot reuse a historical verification timestamp for a different candidate", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await writeDocument(
                root,
                "ordinary",
                document("ordinary-id", `validatedCommit: ${"c".repeat(40)}\n`).replace(
                    "status: ready_for_work",
                    "status: validated",
                ),
            );
            await writeControllerState(
                root,
                { planName: "ordinary", planId: "ordinary-id" },
                {
                    verifiedAt: "2026-01-01T00:00:00.000Z",
                    publicationReceipt: {
                        validatedCommit: "a".repeat(40),
                        publishedCommit: "b".repeat(40),
                        targetBranch: "main",
                    },
                },
            );
            strictEqual((await checkoutPlanDocuments.open(root).load("ordinary"))?.attrs.status, "reviewed");
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("pending identity repair retains committed controller evidence and revision without writes", async () => {
    const root = await fixture.checkout();
    try {
        await withRetainedPlanFixture(root, async () => {
            await enterProjectRuntime(root);
            await writeControllerState(
                root,
                { planName: "ordinary" },
                {
                    executionReport: "committed report",
                },
            );
            await writeDocument(root, "ordinary", document(""));
            const before = await snapshot(root);
            const plan = await checkoutPlanDocuments.open(root).load("ordinary");
            strictEqual(plan?.readAvailability?.kind, "pending");
            strictEqual(plan?.attrs.executionReport, "committed report");
            strictEqual(plan?.controllerRevision, 1);
            deepStrictEqual(await snapshot(root), before);
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

for (const proof of ["matching", "candidate", "published", "target"] as const) {
    test(`confirmed publication proof matches the durable receipt: ${proof}`, async () => {
        const root = await fixture.checkout();
        try {
            await withRetainedPlanFixture(root, async () => {
                const { addEntry } = await import("@runwield/project-runtime/test-fixtures");
                const { createPublicationAttempt } = await import("@runwield/workflow/publication");
                const path = join(root, "execution");
                await git(root, ["worktree", "add", "-b", "execution", path]);
                const publication = {
                    ...createPublicationAttempt({
                        attemptId: "confirmed-attempt",
                        planId: "ordinary-id",
                        planName: "ordinary",
                        targetBranch: "main",
                        executionBranch: "execution",
                        executionCwd: path,
                        publicationRoot: root,
                        validatedCommit: "a".repeat(40),
                        targetHeadAtSeal: "d".repeat(40),
                    }),
                    publishedCommit: "b".repeat(40),
                    phase: "publication_verified" as const,
                };
                await addEntry(root, {
                    id: "confirmed-attempt",
                    planId: "ordinary-id",
                    planName: "ordinary",
                    path,
                    branch: "execution",
                    baseBranch: "main",
                    baseRef: "main",
                    baseCommit: await git(root, ["rev-parse", "HEAD"]),
                    status: "active",
                    createdAt: "now",
                    updatedAt: "now",
                    publication,
                });
                await writeControllerState(
                    root,
                    { planName: "ordinary", planId: "ordinary-id" },
                    {
                        publicationReceipt: {
                            validatedCommit: proof === "candidate" ? "c".repeat(40) : publication.validatedCommit,
                            publishedCommit: proof === "published" ? "c".repeat(40) : publication.publishedCommit,
                            targetBranch: proof === "target" ? "release" : publication.targetBranch,
                        },
                    },
                );
                const before = await snapshot(root);
                const plan = await checkoutPlanDocuments.open(root).load("ordinary");
                const view = await inspectControllerView(root, { planName: "ordinary", planId: "ordinary-id" }, {});
                strictEqual(view.publicationConfirmed, proof === "matching");
                if (proof === "matching") strictEqual(plan?.attrs.status, "verified");
                strictEqual(plan?.attrs.worktreeId, undefined);
                deepStrictEqual(await snapshot(root), before);
            });
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}
