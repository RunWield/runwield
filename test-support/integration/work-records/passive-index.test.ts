import { inspectWorkRecordIndex } from "@runwield/plans/testing/work-record-index";
import { workRecordIndex } from "@runwield/plans/work-record-index";
import { projects } from "@runwield/projects";
import { test } from "node:test";
import { deepEqual, equal, ok, rejects } from "node:assert/strict";
import { lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";
import { defineCommittedGitFixture } from "../../git-test-fixture.ts";
import { enterProjectRuntime, resolveProjectRuntimeLayout } from "@runwield/project-runtime/layout";
import { restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import { createWorkRecordMnemotecaFixture } from "./test-fixtures/mnemoteca-port.ts";
import type { WorkRecordMnemotecaCommandOptions } from "@runwield/plans/work-record-mnemoteca";

const fixture = defineCommittedGitFixture();
function canonicalDatabase(root: string): string {
    const inspected = projects.checkout.inspect(root);
    if (inspected.kind !== "existing") throw new Error("Fixture has no canonical Project identity.");
    return join(
        inspected.identity.executionAccountHome,
        ".wld",
        "projects",
        inspected.identity.projectId,
        "internal",
        "work-records",
        "index.sqlite3",
    );
}
for (const canonical of [false, true]) {
    test(`Work Record search preserves identity-free Project sources${canonical ? " during index bootstrap" : ""}`, async () => {
        const root = await realpath(await fixture.checkout());
        try {
            if (canonical)
                await restoreWorkRecordDocument(
                    root,
                    {
                        kind: "work_record",
                        recordId: crypto.randomUUID(),
                        status: "approved",
                        scope: "planned_change",
                        origin: "internal",
                        completionMode: "verified",
                        createdAt: "2026-01-01T00:00:00Z",
                        provenance: { sourcePlans: [crypto.randomUUID()] },
                    },
                    "# Example\n\n## Summary\n\nSearchable knowledge.\n",
                );
            const before = await readdir(root);
            const config = await readFile(join(root, ".git", "config"), "utf8");
            const external = createWorkRecordMnemotecaFixture();
            const options = {
                mnemotecaPort: {
                    run: async (args: string[], commandOptions: WorkRecordMnemotecaCommandOptions) => {
                        deepEqual(
                            commandOptions,
                            canonical
                                ? { cwd: root, env: { MNEMOTECA_DB_PATH: canonicalDatabase(root) } }
                                : { cwd: root },
                        );
                        return await external.run(args, commandOptions);
                    },
                },
            };
            const result = await workRecordIndex.search(root, "knowledge", options);
            equal(result.records.length, canonical ? 1 : 0);
            if (!canonical) deepEqual(external.commands(), []);
            equal(projects.checkout.inspect(root).kind, canonical ? "existing" : "fresh");
            deepEqual(await readdir(root), before);
            equal(await readFile(join(root, ".git", "config"), "utf8"), config);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
}

test("Work Record search leaves unadmitted legacy runtime intact", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
        await mkdir(dirname(source), { recursive: true });
        await writeFile(source, "legacy bytes");
        const result = await workRecordIndex.search(root, "knowledge", {
            mnemotecaPort: createWorkRecordMnemotecaFixture(),
        });
        deepEqual(result.records, []);
        equal(projects.checkout.inspect(root).kind, "fresh");
        equal(await readFile(source, "utf8"), "legacy bytes");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("Work Record search uses admitted home index without recovering returning legacy input", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        const layout = await enterProjectRuntime(root);
        const source = join(getRunWieldRuntimeDir(root), "internal", "debug", "trace");
        await mkdir(dirname(source), { recursive: true });
        await writeFile(source, "returning bytes");
        const database = canonicalDatabase(root);
        await mkdir(dirname(database), { recursive: true });
        await writeFile(database, "fixture database");
        const external = createWorkRecordMnemotecaFixture();
        await workRecordIndex.search(root, "knowledge", {
            mnemotecaPort: {
                run: async (args, options) => {
                    equal(options?.env?.MNEMOTECA_DB_PATH, canonicalDatabase(root));
                    return await external.run(args, options);
                },
            },
        });
        equal(external.commands()[0][0], "list");
        equal(await readFile(source, "utf8"), "returning bytes");
        ok(resolveProjectRuntimeLayout(root).primary.internalRoot === layout.primary.internalRoot);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("empty admitted Work Record catalog reads without creating a database", async () => {
    const root = await realpath(await fixture.checkout());
    try {
        await enterProjectRuntime(root);
        const database = canonicalDatabase(root);
        const result = await workRecordIndex.search(root, "knowledge", {
            mnemotecaPort: {
                run: () => {
                    throw new Error("Unexpected Mnemoteca command.");
                },
            },
        });
        deepEqual(result, {
            query: "knowledge",
            accessMode: "current",
            records: [],
            staleRecordIds: [],
            bootstrapped: false,
            rebuild: null,
        });
        await rejects(lstat(database), { code: "ENOENT" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

const staleRecordId = "11111111-1111-4111-8111-111111111111";

function processResult(stdout: string, stderr = "") {
    const encode = (text: string) => new TextEncoder().encode(text);
    return { success: !stderr, code: stderr ? 1 : 0, stdout: encode(stdout), stderr: encode(stderr) };
}

const canonicalRecordId = "22222222-2222-4222-8222-222222222222";

async function verifyIndexSearch(hasCanonicalRecords: boolean, scenario: IndexSearchScenario) {
    const root = await realpath(await fixture.checkout());
    try {
        await enterProjectRuntime(root);
        const index = createWorkRecordMnemotecaFixture();
        if (hasCanonicalRecords) {
            const record = await restoreWorkRecordDocument(
                root,
                {
                    kind: "work_record",
                    recordId: canonicalRecordId,
                    status: "approved",
                    scope: "planned_change",
                    origin: "internal",
                    completionMode: "verified",
                    createdAt: "2026-01-01T00:00:00Z",
                    provenance: { sourcePlans: [crypto.randomUUID()] },
                },
                "# Current example\n\n## Summary\n\nCurrent knowledge.\n",
            );
            await workRecordIndex.sync(root, record, { mnemotecaPort: index });
        }
        const database = canonicalDatabase(root);
        const collection = await inspectWorkRecordIndex.collectionName(root);
        await mkdir(dirname(database), { recursive: true });
        await writeFile(database, "fixture database");
        const missing = `Error: collection "${collection}" does not exist; run 'mnemoteca init --name ${collection}' first`;
        const matchingIds = hasCanonicalRecords ? [canonicalRecordId, staleRecordId] : [staleRecordId];
        const outputs = {
            populated: processResult("[42] Old knowledge."),
            empty: processResult("No documents found."),
            absent: processResult("", missing),
            locked: processResult("", "Error: looking up collection: database is locked"),
            matches: processResult(
                JSON.stringify({
                    results: matchingIds.map((id) => ({ metadata: { tags: [`work-record:${id}`] } })),
                }),
            ),
        };
        const expectedArgs = {
            list: ["list", "--name", collection, "--format", "plain", "--limit", "1"],
            search: ["search", "--name", collection, "--format", "json", "--limit", "20", "knowledge"],
        };
        const steps = [...scenario.steps];
        const result = workRecordIndex.search(root, "knowledge", {
            mnemotecaPort: {
                run(args, command) {
                    deepEqual(command, { cwd: root, env: { MNEMOTECA_DB_PATH: database } });
                    if (args[0] === "tags" && hasCanonicalRecords) return index.run(args, command);
                    const step = steps.shift();
                    ok(step, `Unexpected Mnemoteca command: ${args[0]}`);
                    deepEqual(args, expectedArgs[step[0]]);
                    return Promise.resolve(outputs[step[1]]);
                },
            },
        });

        if (scenario.error) {
            await rejects(result, scenario.error);
        } else {
            const found = await result;
            deepEqual(
                found.records.map((record) => record.recordId),
                hasCanonicalRecords && scenario.matches ? [canonicalRecordId] : [],
            );
            deepEqual(found.staleRecordIds, scenario.matches ? [staleRecordId] : []);
            equal(found.bootstrapped, false);
        }
        deepEqual(steps, []);
        equal(await readFile(database, "utf8"), "fixture database");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

type IndexCommandStep = readonly [
    command: "list" | "search",
    output: "populated" | "empty" | "absent" | "locked" | "matches",
];

interface IndexSearchScenario {
    name: string;
    steps: IndexCommandStep[];
    matches?: boolean;
    error?: RegExp;
}

const emptyCatalogScenarios: IndexSearchScenario[] = [
    { name: "absent collection", steps: [["list", "absent"]] },
    { name: "empty collection", steps: [["list", "empty"]] },
    {
        name: "stale collection",
        steps: [
            ["list", "populated"],
            ["search", "matches"],
        ],
        matches: true,
    },
];

for (const scenario of emptyCatalogScenarios) {
    test(`empty admitted Work Record catalog with ${scenario.name}`, async () => {
        await verifyIndexSearch(false, scenario);
    });
}

const concurrentIndexScenarios: IndexSearchScenario[] = [
    {
        name: "collection cleared after listing",
        steps: [
            ["list", "populated"],
            ["search", "absent"],
            ["list", "absent"],
        ],
    },
    {
        name: "collection recreated but empty after listing",
        steps: [
            ["list", "populated"],
            ["search", "absent"],
            ["list", "empty"],
        ],
    },
    {
        name: "collection repopulated after listing",
        steps: [
            ["list", "populated"],
            ["search", "absent"],
            ["list", "populated"],
            ["search", "matches"],
        ],
        matches: true,
    },
    {
        name: "search fails without an absent collection",
        steps: [
            ["list", "populated"],
            ["search", "locked"],
        ],
        error: /database is locked/,
    },
    {
        name: "second listing fails without an absent collection",
        steps: [
            ["list", "populated"],
            ["search", "absent"],
            ["list", "locked"],
        ],
        error: /database is locked/,
    },
    {
        name: "the collection disappears again before the retry",
        steps: [
            ["list", "populated"],
            ["search", "absent"],
            ["list", "populated"],
            ["search", "absent"],
        ],
        error: /does not exist/,
    },
];

for (const hasCanonicalRecords of [false, true]) {
    for (const scenario of concurrentIndexScenarios) {
        test(`Work Record search ${hasCanonicalRecords ? "with" : "without"} canonical records when ${scenario.name}`, async () => {
            await verifyIndexSearch(hasCanonicalRecords, scenario);
        });
    }
}
