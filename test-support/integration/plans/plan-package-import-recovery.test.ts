import { checkoutPlanLocations } from "@runwield/plans/checkout-plan-locations";
import { importPlanPackages } from "@runwield/plans/testing/plan-import";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import {
    packageFixture,
    tree,
    driver,
    read,
    create,
    documents,
    startDriver,
} from "../../../src/shared/testing/plan-package-fixture.ts";
import {
    listPlanPackages,
    listPlanPackageHeaders,
    readPlanPackage,
    recoverPlanPackages,
    updatePlanPackageMetadata,
    readPlanImportEvidence,
    renamePlanPackage,
    type PackageCatalog,
    type PackageInspection,
    type PlanImportResult,
} from "@runwield/plans/package-storage";
import { git } from "../../../src/shared/git-test-fixture.ts";
import { checkoutPlanAccess } from "@runwield/plans/checkout-access";

interface PendingImportInspection {
    result: {
        catalog: PackageCatalog;
        headers: Awaited<ReturnType<typeof listPlanPackageHeaders>>;
        selected: PackageInspection;
    };
}

function readPendingImportInspection(output: string): PendingImportInspection["result"] {
    const inspection: PendingImportInspection = JSON.parse(output.trim().split("\n").at(-1)!);
    return inspection.result;
}

async function family(root: string) {
    const selection = join(root, "docs/plans");
    await fs.mkdir(selection, { recursive: true });
    await fs.writeFile(join(selection, "a.md"), "# Draft A\n");
    await fs.writeFile(join(selection, "b.md"), "# Draft B\n");
    return selection;
}

for (const boundary of [
    "import-intent",
    "import-allocated",
    "staged-package",
    "moved-resource",
    "metadata",
    "import-all-moved",
    "import-committed",
])
    test(`import interruption at ${boundary} preserves one complete batch and durable IDs`, async () => {
        const f = await packageFixture();
        try {
            await create(f.identity);
            const selection = await family(f.root);
            const sources = await tree(selection);
            const interrupted = await driver({ identity: f.identity, command: "import", selection, boundary });
            equal(interrupted.code, 86, JSON.stringify(interrupted));
            const reserved: { reservedPlanIds: string[] } = JSON.parse(interrupted.output.trim().split("\n").at(-1)!);
            const home = join(f.identity.executionAccountHome, ".wld/projects", f.identity.projectId);
            const before = await tree(home);
            const catalog = await listPlanPackages(f.identity);
            const committed = boundary === "import-committed";
            equal(catalog.packages.length, committed ? 3 : 1, JSON.stringify(catalog));
            for (const name of ["a", "b"])
                equal((await readPlanPackage(f.identity, { name })).kind, committed ? "loaded" : "pending_recovery");
            for (const planId of reserved.reservedPlanIds)
                equal((await readPlanPackage(f.identity, { planId })).kind, committed ? "loaded" : "pending_recovery");
            equal((await readPlanPackage(f.identity, { planId: "plan-one" })).kind, "loaded");
            const reopened = await driver({ identity: f.identity, command: "list" });
            equal(reopened.code, 0, reopened.errors);
            deepEqual(await tree(home), before, "passive reads cannot repair imports");
            await recoverPlanPackages(f.identity);
            const result = await importPlanPackages(f.identity, selection);
            ok(result.kind === "existing", JSON.stringify(result));
            deepEqual([...result.planIds].sort(), [...reserved.reservedPlanIds].sort());
            equal((await listPlanPackages(f.identity)).packages.length, 3);
            const p = await read(f.identity, result.planIds[0]);
            await updatePlanPackageMetadata(f.identity, p.metadata.planId, p.metadata.revision, {
                definition: { ...p.metadata.definition, status: "approved" },
            });
            const settled = await tree(home);
            await recoverPlanPackages(f.identity);
            deepEqual(await tree(home), settled, "recovery cannot replay over newer edits");
            deepEqual(await tree(selection), sources);
            await fs.rm(selection, { recursive: true });
            await recoverPlanPackages(f.identity);
            const repeated = await importPlanPackages(f.identity, selection);
            ok(repeated.kind === "existing");
            deepEqual([...repeated.planIds].sort(), [...result.planIds].sort());
            equal((await read(f.identity, p.metadata.planId)).metadata.definition.status, "approved");
            const evidence = await readPlanImportEvidence(f.identity, p.metadata.references.legacyImport!);
            equal(Buffer.from(evidence.source.bytes!, "base64").toString(), "# Draft A\n");
        } finally {
            await f.cleanup();
        }
    });

test("a batch committing entirely during a catalog scan causes a complete reread", async () => {
    const f = await packageFixture();
    try {
        await create(f.identity);
        const selection = await family(f.root);
        const result = await driver({
            identity: f.identity,
            command: "list",
            selection,
            boundary: "commit-import-during-scan",
        });
        equal(result.code, 0, JSON.stringify(result));
        const line = result.output.trim().split("\n").at(-1)!;
        const response = JSON.parse(line);
        equal(response.result.packages.length, 3, line);
        equal(response.result.issues.length, 0, line);
    } finally {
        await f.cleanup();
    }
});

test("workflow reads wait for publication while passive reads report the pending import", async () => {
    const f = await packageFixture();
    const processes: ReturnType<typeof startDriver>[] = [];
    try {
        await create(f.identity);
        const selection = await family(f.root);
        const barrier = join(f.root, "finish-import");
        const scopeBarrier = join(f.root, "read-in-admitted-scope");
        const activated = startDriver({
            identity: f.identity,
            command: "activated-workflow-location",
            name: "one",
            boundary: "observe-import-reader",
            barrier: scopeBarrier,
        });
        processes.push(activated);
        await activated.ready("scope-admitted");
        const writer = startDriver({
            identity: f.identity,
            command: "import",
            selection,
            barrier,
            boundary: "pause-import-publication",
        });
        processes.push(writer);
        await writer.ready("publication-pending");

        const raw = await driver({ identity: f.identity, command: "inspect-pending-import", name: "a" });
        equal(raw.code, 0, raw.output);
        const pending = readPendingImportInspection(raw.output);
        for (const inspection of [pending.catalog, pending.headers]) {
            equal(inspection.packages.length, 1);
            equal(inspection.packages[0].metadata.name, "one");
            equal(inspection.issues.length, 1);
            equal(inspection.issues[0].kind, "pending_recovery");
        }
        equal(pending.selected.kind, "pending_recovery");

        const packages = join(f.identity.executionAccountHome, ".wld/projects", f.identity.projectId, "plans");
        const imported = join(packages, "a");
        const importedContext = join(imported, "context.md");
        const retained = await fs.readFile(importedContext);
        const importedValidation = join(imported, "validation.md");
        const validation = "Use the verification instructions in context.md.\n";
        await fs.writeFile(importedValidation, validation, { flag: "wx" });
        try {
            const exact = await driver({ identity: f.identity, command: "inspect-pending-import", name: "a" });
            equal(exact.code, 0, exact.output);
            const result = readPendingImportInspection(exact.output);
            for (const inspection of [result.catalog, result.headers]) {
                deepEqual(
                    inspection.issues.map(({ kind }) => kind),
                    ["pending_recovery"],
                );
            }
            equal(await fs.readFile(importedValidation, "utf8"), validation);
            await fs.writeFile(importedValidation, "Changed validation document\n");
            const changed = await driver({ identity: f.identity, command: "inspect-pending-import", name: "a" });
            equal(changed.code, 0, changed.output);
            const changedInspection = readPendingImportInspection(changed.output);
            for (const inspection of [changedInspection.catalog, changedInspection.headers]) {
                deepEqual(
                    inspection.issues.filter(({ kind }) => kind === "unavailable").map(({ path }) => path),
                    [imported],
                );
            }
            deepEqual(await fs.readFile(importedContext), retained);
            await fs.rm(importedValidation);
            await fs.mkdir(importedValidation);
            const nestedDangling = join(importedValidation, "dangling");
            if (process.platform !== "win32")
                await fs.symlink(join(importedValidation, "missing-target"), nestedDangling);
            const wrongType = await driver({ identity: f.identity, command: "inspect-pending-import", name: "a" });
            equal(wrongType.code, 0, wrongType.output);
            const damaged = readPendingImportInspection(wrongType.output);
            for (const inspection of [damaged.catalog, damaged.headers]) {
                deepEqual(
                    inspection.issues.filter(({ kind }) => kind === "unavailable").map(({ path }) => path),
                    [imported],
                );
                equal(inspection.issues.filter(({ kind }) => kind === "pending_recovery").length, 1);
                if (process.platform !== "win32")
                    deepEqual(
                        inspection.issues.filter(({ kind }) => kind === "unsafe_path").map(({ path }) => path),
                        [nestedDangling],
                    );
            }
            equal((await fs.stat(importedValidation)).isDirectory(), true);
            if (process.platform !== "win32") equal((await fs.lstat(nestedDangling)).isSymbolicLink(), true);
            deepEqual(await fs.readFile(importedContext), retained);
        } finally {
            await fs.rm(importedValidation, { recursive: true, force: true });
        }
        const unrelated = join(packages, "unrelated");
        const dangling = join(packages, "dangling");
        await fs.mkdir(unrelated);
        await fs.writeFile(join(unrelated, "context.md"), retained);
        await fs.writeFile(importedContext, "Changed outside the pending import\n");
        if (process.platform !== "win32") await fs.symlink(join(packages, "missing-target"), dangling);
        try {
            const corrupt = await driver({ identity: f.identity, command: "inspect-pending-import", name: "a" });
            equal(corrupt.code, 0, corrupt.output);
            const result = readPendingImportInspection(corrupt.output);
            for (const inspection of [result.catalog, result.headers]) {
                const issues = inspection.issues;
                deepEqual(
                    issues
                        .filter(({ kind }) => kind === "unavailable")
                        .map(({ path }) => path)
                        .sort(),
                    [imported, unrelated].sort(),
                );
                equal(issues.filter(({ kind }) => kind === "pending_recovery").length, 1);
                if (process.platform !== "win32")
                    deepEqual(
                        issues.filter(({ kind }) => kind === "unsafe_path").map(({ path }) => path),
                        [dangling],
                    );
            }
        } finally {
            await fs.writeFile(importedContext, retained);
            await fs.rm(unrelated, { recursive: true });
            await fs.rm(dangling, { force: true });
        }

        const readers = (["workflow-location", "workflow-admission"] as const).map((command) => {
            const reader = startDriver({ identity: f.identity, command, name: "a", boundary: "observe-import-reader" });
            processes.push(reader);
            return reader;
        });
        await fs.writeFile(scopeBarrier, "read");
        await Promise.all([activated, ...readers].map((reader) => reader.ready("import-reader-blocked")));
        await fs.writeFile(barrier, "commit");
        equal((await writer.done).code, 0);
        for (const [reader, markdown] of [
            [activated, documents["context.md"]],
            ...readers.map((reader) => [reader, "# Draft A\n"] as const),
        ] as const) {
            const { code, output } = await reader.done;
            equal(code, 0, output);
            const { result } = JSON.parse(output.trim().split("\n").at(-1)!);
            equal(result.markdown, markdown);
        }
    } finally {
        await stopProcesses(processes);
        await f.cleanup();
    }
});

async function stopProcesses(processes: ReturnType<typeof startDriver>[]) {
    for (const { child } of processes) if (child.exitCode === null) child.kill();
    await Promise.allSettled(processes.map(({ done }) => done));
}

test("workflow location resolves a rebound name when publication changes its selection", async () => {
    const f = await packageFixture();
    try {
        const original = await create(f.identity);
        const result = await driver({
            identity: f.identity,
            command: "workflow-location",
            name: original.metadata.name,
            boundary: "change-workflow-generation",
        });
        equal(result.code, 0, result.output);
        const { result: plan } = JSON.parse(result.output.trim().split("\n").at(-1)!);
        equal(plan.attrs.planId, "replacement");
        equal(plan.markdown, "# Created\n");
        equal((await read(f.identity)).metadata.name, "renamed");
        equal(plan.admittedMarkdown, plan.markdown);
    } finally {
        await f.cleanup();
    }
});

test("workflow location preserves an admitted name when another Plan takes it", async () => {
    const f = await packageFixture();
    try {
        const original = await create(f.identity);
        const { name, planId, revision } = original.metadata;
        await checkoutPlanAccess.withWorkflow(
            f.root,
            name,
            async () => {
                await renamePlanPackage(f.identity, planId, revision, "renamed");
                await create(f.identity, { name, planId: "replacement" });
                await rejects(checkoutPlanLocations.inspect(f.root, name), /bound Plan identity changed/);
            },
            planId,
        );
    } finally {
        await f.cleanup();
    }
});

test("workflow location waits for a related Plan name during publication", async () => {
    const f = await packageFixture();
    const processes: ReturnType<typeof startDriver>[] = [];
    try {
        const parent = await create(f.identity);
        await create(f.identity, { name: "child", planId: "child", parentPlanId: parent.metadata.planId });
        const readerBarrier = join(f.root, "read-relations");
        const writerBarrier = join(f.root, "finish-parent-write");
        const reader = startDriver({
            identity: f.identity,
            command: "workflow-location",
            name: "child",
            boundary: "observe-import-reader-relations",
            barrier: readerBarrier,
        });
        processes.push(reader);
        await reader.ready("reading-relations");
        const writer = startDriver({ identity: f.identity, command: "publish-plan-batch", barrier: writerBarrier });
        processes.push(writer);
        await writer.ready("publication-pending");
        await fs.writeFile(readerBarrier, "read");
        await reader.ready("import-reader-blocked");
        await fs.writeFile(writerBarrier, "commit");
        equal((await writer.done).code, 0);
        const { code, output } = await reader.done;
        equal(code, 0, output);
        const { result: plan } = JSON.parse(output.trim().split("\n").at(-1)!);
        equal(plan.attrs.parentPlan, parent.metadata.name);
    } finally {
        await stopProcesses(processes);
        await f.cleanup();
    }
});

for (const phase of ["selection", "recheck"] as const)
    test(`saved workflow admission waits for a same-Plan write during ${phase}`, async () => {
        const f = await packageFixture();
        const processes: ReturnType<typeof startDriver>[] = [];
        try {
            const original = await create(f.identity);
            const writerBarrier = join(f.root, "finish-plan-write");
            const readerBarrier = join(f.root, "recheck-admission");
            const startReader = () => {
                const reader = startDriver({
                    identity: f.identity,
                    command: "saved-workflow-admission",
                    expectedRevision: original.metadata.revision,
                    name: original.metadata.name,
                    boundary: phase === "recheck" ? "observe-import-reader-recheck" : "observe-import-reader",
                    ...(phase === "recheck" ? { barrier: readerBarrier } : {}),
                });
                processes.push(reader);
                return reader;
            };
            const recheckingReader = phase === "recheck" ? startReader() : undefined;
            if (recheckingReader) await recheckingReader.ready("admission-recheck");
            const writer = startDriver({ identity: f.identity, command: "publish-plan-batch", barrier: writerBarrier });
            processes.push(writer);
            await writer.ready("publication-pending");
            const reader = recheckingReader ?? startReader();
            if (recheckingReader) await fs.writeFile(readerBarrier, "read");
            await reader.ready("import-reader-blocked");
            await fs.writeFile(writerBarrier, "commit");
            equal((await writer.done).code, 0);
            const result = await reader.done;
            equal(result.code, 2, result.output);
            ok(result.output.includes("Package selection changed; reload its current metadata."), result.output);
            equal((await read(f.identity)).metadata.revision, original.metadata.revision + 1);
        } finally {
            await stopProcesses(processes);
            await f.cleanup();
        }
    });

test("workflow location and admission leave an interrupted import pending", async () => {
    const f = await packageFixture();
    try {
        const selection = await family(f.root);
        const interrupted = await driver({
            identity: f.identity,
            command: "import",
            selection,
            boundary: "import-intent",
        });
        equal(interrupted.code, 86, JSON.stringify(interrupted));
        const home = projects.home.storeLocation(f.identity);
        const before = await tree(home);
        await rejects(checkoutPlanLocations.inspect(f.root, "a"), /import batch is pending recovery/);
        await rejects(
            checkoutPlanAccess.withWorkflow(f.root, "a", async () => {}),
            /import batch is pending recovery/,
        );
        deepEqual(await tree(home), before);
    } finally {
        await f.cleanup();
    }
});

test("overlapping concurrent file and folder imports allocate an ID-less source once", async () => {
    const f = await packageFixture();
    try {
        const selection = await family(f.root);
        const barrier = join(f.root, "go");
        const first = startDriver({ identity: f.identity, command: "import", selection, barrier });
        const second = startDriver({
            identity: f.identity,
            command: "import",
            selection: join(selection, "a.md"),
            barrier,
        });
        await Promise.all([first.ready(), second.ready()]);
        await fs.writeFile(barrier, "go");
        const results = await Promise.all([first.done, second.done]);
        for (const result of results) {
            equal(result.code, 0, JSON.stringify(result));
            ok(!result.output.includes('"kind":"conflict"'));
        }
        const catalog = await listPlanPackages(f.identity);
        equal(catalog.packages.length, 2);
        equal(new Set(catalog.packages.map((p) => p.metadata.planId)).size, 2);
    } finally {
        await f.cleanup();
    }
});

test("worktree imports share repository-relative source allocation", async () => {
    const f = await packageFixture();
    try {
        const selection = await family(f.root);
        await git(f.root, ["add", "docs"]);
        await git(f.root, ["commit", "-m", "fixture"]);
        const worktree = join(f.root, "worktree");
        await git(f.root, ["worktree", "add", "-b", "other", worktree]);
        const identity = await projects.checkout.admit(worktree);
        ok(identity.kind === "existing");
        const results = await Promise.all([
            driver({ identity: f.identity, command: "import", selection }),
            driver({ identity: identity.identity, command: "import", selection: join(worktree, "docs/plans") }),
        ]);
        for (const result of results) {
            equal(result.code, 0, JSON.stringify(result));
            ok(!result.output.includes('"kind":"conflict"'), result.output);
        }
        equal((await listPlanPackages(f.identity)).packages.length, 2);
    } finally {
        await f.cleanup();
    }
});

for (const command of ["create", "rename"] as const)
    test(`ordinary ${command} competing with import cannot publish the same name twice`, async () => {
        const f = await packageFixture();
        try {
            const selection = await family(f.root);
            if (command === "rename") await create(f.identity, { planId: "creator", name: "original" });
            const results = await Promise.all([
                driver({ identity: f.identity, command: "import", selection }),
                driver({ identity: f.identity, command, planId: "creator", name: "a" }),
            ]);
            const catalog = await listPlanPackages(f.identity);
            equal(catalog.issues.length, 0);
            equal(catalog.packages.filter((p) => p.metadata.name === "a").length, 1);
            ok(
                results.some(
                    (result) => result.output.includes('"kind":"committed"') || result.output.includes('"name":"a"'),
                ),
            );
            if (catalog.packages.length === 1)
                equal((await readPlanPackage(f.identity, { name: "b" })).kind, "missing");
        } finally {
            await f.cleanup();
        }
    });

test("explicitly linked clones share publication uniqueness without merging distinct source locators", async () => {
    const f = await packageFixture();
    try {
        await family(f.root);
        await git(f.root, ["add", "docs"]);
        await git(f.root, ["commit", "-m", "clone import fixture"]);
        const one = join(f.root, "clone-one"),
            two = join(f.root, "clone-two");
        await git(f.root, ["clone", f.root, one]);
        await git(f.root, ["clone", f.root, two]);
        const first = await projects.checkout.admit(one);
        ok(first.kind === "existing");
        const pending = await projects.checkout.admit(two);
        ok(pending.kind === "pending", JSON.stringify(pending));
        const linked = await projects.checkout.admit(two, {
            choice: { kind: "link", projectId: first.identity.projectId, candidates: pending.candidates },
        });
        ok(linked.kind === "existing");
        equal(first.identity.projectId, linked.identity.projectId);
        ok(first.identity.repositoryId !== linked.identity.repositoryId);
        const imports = await Promise.all(
            [first.identity, linked.identity].map(async (identity, index) => {
                const selection = join(index === 0 ? one : two, "docs/plans");
                const response = await driver({ identity, command: "import", selection });
                equal(response.code, 0, response.errors || response.output);
                const { result }: { result: PlanImportResult } = JSON.parse(response.output.trim().split("\n").at(-1)!);
                return { result, selection };
            }),
        );
        const winner = imports.find(({ result }) => result.kind === "committed")?.result;
        ok(winner?.kind === "committed", JSON.stringify(imports));
        equal(winner.importedPlanIds.length, 2);
        const loser = imports.find(({ result }) => result.kind === "existing");
        ok(loser?.result.kind === "existing", JSON.stringify(imports));
        deepEqual(loser.result.planIds, []);
        deepEqual(loser.result.importedPlanIds, []);
        deepEqual(loser.result.existingPlanIds, []);
        deepEqual(
            loser.result.skipped?.map(({ path, reason }) => ({ path, reason })),
            ["a", "b"].map((name) => ({
                path: join(loser.selection, `${name}.md`),
                reason: `Plan name already exists: ${name}`,
            })),
        );
        equal((await listPlanPackages(first.identity)).packages.length, 2);
    } finally {
        await f.cleanup();
    }
});

test("source membership changing during capture leaves every new package unpublished", async () => {
    const f = await packageFixture();
    try {
        const selection = await family(f.root);
        const result = await driver({
            identity: f.identity,
            command: "import",
            selection,
            mutateEvidencePath: join(selection, "a.md"),
            mutateEvidenceDestination: join(selection, "c.md"),
            mutateEvidenceText: "# Added during capture\n",
        });
        equal(result.code, 0, JSON.stringify(result));
        ok(result.output.includes('"kind":"pending"'), result.output);
        equal((await listPlanPackages(f.identity)).packages.length, 0);
        equal((await importPlanPackages(f.identity, selection)).kind, "committed");
        equal((await listPlanPackages(f.identity)).packages.length, 3);
    } finally {
        await f.cleanup();
    }
});
