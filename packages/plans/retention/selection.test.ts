import { createHash } from "node:crypto";
import { deepEqual, equal, rejects } from "node:assert/strict";
import {
    chmod,
    link,
    lstat,
    mkdir,
    mkdtemp,
    open,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { checkedProjectRuntimeLayout, enterProjectRuntime } from "@runwield/project-runtime/layout";
import { projects } from "@runwield/projects";
import { removeContainedCopy } from "@runwield/resources/fs";
import { addEntry } from "@runwield/project-runtime/test-fixtures";
import { setCustomSetting } from "@runwield/pi-ai/settings";
import { defineCommittedGitFixture, git } from "../../../test-support/git-test-fixture.ts";
import { checkoutPlanDocuments } from "../checkout-plan-documents.ts";
import { injectFrontMatter } from "../format.ts";
import { withRetainedCheckoutSource } from "../retained-checkout.ts";
import { projectRetention, type ApprovedPrune } from "@runwield/plans/retention";
import { workRecords } from "../work-records.ts";
import {
    collectLegacyArchivedPlanUnits,
    legacyArchiveBinding,
    LEGACY_STAGE_PREFIX,
    type ArchivedPlanUnit,
} from "./legacy-archive.ts";
import { selectArchivedPlansForPrune } from "./selection.ts";

function unit(name: string, planId: string | undefined, archivedAt: string | undefined): ArchivedPlanUnit {
    return { name, planId, archivedAt, paths: [] };
}

test("archive retention selection excludes ineligible units from deletion and keepLast slots", () => {
    const now = new Date("2026-09-01T00:00:00Z");
    const old = "2026-08-01T00:00:00Z";
    const recent = "2026-08-30T00:00:00Z";

    const selection = selectArchivedPlansForPrune({
        units: [
            unit("old", "p1", old),
            unit("recent-a", "p2", recent),
            unit("recent-b", "p3", recent),
            unit("no-work-record-a", "x1", old),
            unit("no-plan-id", undefined, old),
        ],
        workRecordPlanIds: new Set(["p1", "p2", "p3"]),
        policy: { retentionDays: 14, keepLast: 2 },
        now,
    });

    deepEqual(
        selection.due.map((entry) => entry.name),
        ["old"],
    );
    deepEqual(
        selection.sparedByKeepLast.map((entry) => entry.name),
        ["recent-a", "recent-b"],
    );
    deepEqual(
        selection.ineligible.map((entry) => entry.name),
        ["no-work-record-a", "no-plan-id"],
    );
});

test("archive retention selection supports zero-day retention and missing archivedAt", () => {
    const now = new Date("2026-09-01T00:00:00Z");

    const selection = selectArchivedPlansForPrune({
        units: [unit("just-now", "p1", now.toISOString()), unit("missing-date", "p2", undefined)],
        workRecordPlanIds: new Set(["p1", "p2"]),
        policy: { retentionDays: 0, keepLast: 0 },
        now,
    });

    deepEqual(
        selection.due.map((entry) => entry.name),
        ["just-now", "missing-date"],
    );
});

const committed = defineCommittedGitFixture();

async function withLegacyArchive(run: (cwd: string) => Promise<void>) {
    const cwd = await realpath(await committed.checkout());
    try {
        await enterProjectRuntime(cwd);
        const project = projects.checkout.inspect(cwd);
        if (project.kind !== "existing") throw new Error("Missing Project identity in retained checkout fixture.");
        await withRetainedCheckoutSource(project.identity, () => run(cwd));
    } finally {
        await rm(cwd, { recursive: true });
    }
}

async function writeArchive(cwd: string, name: string, body: string, planId: string) {
    const path = join(cwd, "docs", "plans", "archived", name + ".md");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, injectFrontMatter(body, { planId, status: "verified", archivedAt: "2026-08-01T00:00:00Z" }));
}

async function cover(cwd: string, planId: string) {
    const file = join(cwd, "docs/work-records", planId + ".md");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(
        file,
        workRecords.documents.format(
            {
                recordId: crypto.randomUUID(),
                createdAt: "2026-08-01T00:00:00Z",
                kind: "work_record",
                scope: "planned_change",
                origin: "internal",
                completionMode: "verified",
                status: "approved",
                provenance: { sourcePlans: [planId] },
            },
            "# Outcome\n\n## Summary\n\nCovered work.",
        ),
    );
}

async function approve(cwd: string, name: string) {
    const due = (await projectRetention.previewPlans(cwd)).due.find((unit) => unit.name === name);
    if (!due?.token) throw new Error("Fixture archive is not due: " + name);
    return { token: due.token, label: name };
}

async function seedFamily(cwd: string, child = "01-child") {
    await setCustomSetting("plans", { archiveRetentionDays: 0, archiveKeepLast: 0 }, "project", cwd);
    await writeArchive(cwd, "epic", "# Epic", "epic-id");
    await writeArchive(cwd, "epic/" + child, "# Child", "child-id");
    await cover(cwd, "epic-id");
}

test("confirmed legacy archive removes the covered Epic family and leaves another archive", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        await writeArchive(cwd, "solo", "# Solo", "solo-id");
        await writeFile(join(cwd, "docs/plans/archived/epic/manual-qa.md"), "# QA\n");

        const [unit] = (await projectRetention.previewPlans(cwd)).due;
        deepEqual(unit.paths, [
            "docs/plans/archived/epic.md",
            "docs/plans/archived/epic/01-child.md",
            "docs/plans/archived/epic/manual-qa.md",
        ]);
        deepEqual(await projectRetention.confirm(cwd, "plans", [await approve(cwd, "epic")]), {
            deleted: ["epic"],
            skipped: [],
        });
        await rejects(stat(join(cwd, "docs/plans/archived/epic.md")), { code: "ENOENT" });
        await rejects(stat(join(cwd, "docs/plans/archived/epic")), { code: "ENOENT" });
        equal((await checkoutPlanDocuments.open(cwd).archived("solo"))?.body, "# Solo");
    }));

test(
    "a 255-byte orphan archive directory stays without blocking an unrelated prune",
    { skip: process.platform === "win32" },
    () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const orphan = "o".repeat(255);
            const orphanChild = `docs/plans/archived/${orphan}/01-child.md`;
            await writeArchive(cwd, `${orphan}/01-child`, "# Orphan archive", "orphan-id");
            const saved = await readFile(join(cwd, orphanChild));

            const preview = await projectRetention.previewPlans(cwd);
            deepEqual(
                preview.due.map((unit) => unit.name),
                ["epic"],
            );
            deepEqual(
                preview.ineligible.map(({ name, paths }) => ({ name, paths })),
                [{ name: orphan, paths: [orphanChild] }],
            );
            deepEqual(await projectRetention.confirm(cwd, "plans", [await approve(cwd, "epic")]), {
                deleted: ["epic"],
                skipped: [],
            });
            deepEqual(await readFile(join(cwd, orphanChild)), saved);
            await rejects(stat(join(cwd, "docs/plans/archived/epic.md")), { code: "ENOENT" });
        }),
);

for (const [change, identity] of [
    ["edited", "child-id"],
    ["replaced", "different-plan-id"],
    ["recreated with identical bytes", "child-id"],
]) {
    test(`stale legacy approval preserves the ${change} child and its parent`, () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const root = join(cwd, "docs/plans/archived/epic.md");
            const child = join(cwd, "docs/plans/archived/epic/01-child.md");
            const original = await readFile(root);
            const approved = await approve(cwd, "epic");
            if (change === "recreated with identical bytes") {
                await rename(child, join(cwd, "old-child.md"));
                await writeFile(child, await readFile(join(cwd, "old-child.md")));
            } else {
                if (change === "replaced") await rm(child);
                await writeArchive(cwd, "epic/01-child", "# Updated content", identity);
            }
            const saved = await readFile(child);
            deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), {
                deleted: [],
                skipped: ["epic"],
            });
            deepEqual(await readFile(child), saved);
            deepEqual(await readFile(root), original);
        }));
}

test("an unfinished publication pins the archived parent of a flat child in its retained checkout", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        await writeArchive(cwd, "solo", "# Unrelated archive", "solo-id");
        await cover(cwd, "solo-id");
        const approved = await approve(cwd, "epic");
        const root = join(cwd, "docs/plans/archived/epic.md");
        const child = join(cwd, "docs/plans/archived/epic/01-child.md");
        const original = await readFile(root);
        const saved = await readFile(child);
        const worktree = join(cwd, "retained-attempt");
        await git(cwd, ["worktree", "add", "-b", "retained-attempt", worktree]);
        const executionArchive = join(worktree, "docs/plans/archived");
        await mkdir(executionArchive, { recursive: true });
        await writeFile(
            join(executionArchive, "other-child.md"),
            injectFrontMatter("# Child awaiting publication", {
                status: "verified",
                planId: "other-child-id",
                parentPlan: "epic",
            }),
        );
        const baseCommit = await git(cwd, ["rev-parse", "HEAD"]);
        await addEntry(cwd, {
            id: "retained-attempt",
            planName: "other-child",
            planId: "other-child-id",
            baseBranch: "main",
            baseRef: "main",
            baseCommit,
            branch: "retained-attempt",
            path: worktree,
            status: "completed",
            publication: {
                version: 1,
                revision: 1,
                phase: "candidate_sealed",
                attemptId: "retained-attempt",
                planId: "other-child-id",
                planName: "other-child",
                targetBranch: "main",
                executionBranch: "retained-attempt",
                executionCwd: worktree,
                publicationRoot: cwd,
                validatedCommit: baseCommit,
                targetHeadAtSeal: baseCommit,
                createdAt: "2026-08-01T00:00:00Z",
                updatedAt: "2026-08-01T00:00:00Z",
            },
            createdAt: "2026-08-01",
            updatedAt: "2026-08-01",
        });
        deepEqual(
            (await projectRetention.previewPlans(cwd)).due.map((unit) => unit.name),
            ["solo"],
        );
        deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), {
            deleted: [],
            skipped: ["epic"],
        });
        deepEqual(await readFile(child), saved);
        deepEqual(await readFile(root), original);
    }));

test(
    "legacy pruning refuses mixed archive entries and a redirected archive ancestor",
    { skip: process.platform === "win32" },
    () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const approved = await approve(cwd, "epic");
            const archive = join(cwd, "docs/plans/archived");
            const notes = join(archive, "epic/notes.txt");
            await writeFile(notes, "keep\n");
            deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), { deleted: [], skipped: ["epic"] });
            equal(await readFile(notes, "utf8"), "keep\n");
            await rm(notes);
            const redirected = join(cwd, "unrelated-files");
            await rename(archive, redirected);
            await symlink(redirected, archive);
            await rejects(projectRetention.confirm(cwd, "plans", [approved]), /Symbolic link/);
            equal((await readFile(join(redirected, "epic.md"), "utf8")).includes("# Epic"), true);
            equal((await readFile(join(redirected, "epic/01-child.md"), "utf8")).includes("# Child"), true);
        }),
);

test(
    "a legacy family with a child filename that cannot be replayed remains intact",
    { skip: process.platform === "win32" },
    () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const parent = join(cwd, "docs/plans/archived/epic.md");
            const original = await readFile(parent);
            for (const name of ["colon:child", "back\\slash"]) {
                const approved = await approve(cwd, "epic");
                await writeArchive(cwd, `epic/${name}`, "# Keep", "unsupported-name");
                const child = join(cwd, "docs/plans/archived/epic", name + ".md");
                const saved = await readFile(child);
                deepEqual((await projectRetention.previewPlans(cwd)).due, []);
                deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), { deleted: [], skipped: ["epic"] });
                equal(await projectRetention.pending(cwd, "plans"), undefined);
                deepEqual(await readFile(child), saved);
                deepEqual(await readFile(parent), original);
                await rm(child);
            }
        }),
);

test("a new malformed prune approval rejects the whole batch before saving it", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const valid = await approve(cwd, "epic");
        const invalid = { token: "stale", label: "Old approval" };
        const parent = join(cwd, "docs/plans/archived/epic.md");
        const child = join(cwd, "docs/plans/archived/epic/01-child.md");
        const parentBytes = await readFile(parent);
        const childBytes = await readFile(child);

        await rejects(projectRetention.confirm(cwd, "plans", [valid, invalid]), /Invalid prune approval/);
        equal(await projectRetention.pending(cwd, "plans"), undefined);
        deepEqual(await readFile(parent), parentBytes);
        deepEqual(await readFile(child), childBytes);
        deepEqual(await projectRetention.confirm(cwd, "plans", [valid]), { deleted: ["epic"], skipped: [] });
        await rejects(stat(parent), { code: "ENOENT" });
        await rejects(stat(child), { code: "ENOENT" });
    }));

test("a valid preview token requires a string label before any prune effect", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const valid = await approve(cwd, "epic");
        const invalid: ApprovedPrune[] = JSON.parse(
            JSON.stringify([{ token: valid.token }, { token: valid.token, label: 42 }]),
        );
        const layout = await checkedProjectRuntimeLayout(cwd);
        const journal = join(layout.selected.transitionJournalsDir, "prune-retained-plans.json");
        const parent = join(cwd, "docs/plans/archived/epic.md");
        const child = join(cwd, "docs/plans/archived/epic/01-child.md");
        const parentBytes = await readFile(parent);
        const childBytes = await readFile(child);

        for (const item of invalid) {
            await rejects(projectRetention.confirm(cwd, "plans", [valid, item]), /Invalid prune approval/);
            await rejects(stat(journal), { code: "ENOENT" });
            deepEqual(await readFile(parent), parentBytes);
            deepEqual(await readFile(child), childBytes);
        }
    }));

test("empty confirmations make no new journal and clear an older empty journal only for its checkout", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const valid = await approve(cwd, "epic");
        const project = projects.checkout.inspect(cwd);
        if (project.kind !== "existing") throw new Error("Missing legacy fixture.");
        const layout = await checkedProjectRuntimeLayout(cwd);
        const directory = layout.selected.transitionJournalsDir;
        const journal = join(directory, "prune-retained-plans.json");
        await mkdir(directory, { recursive: true });
        await writeFile(journal + ".lock", "");

        // With the lock file in place, an empty confirmation should not even add a temporary directory entry.
        const oldTime = new Date("2001-01-01T00:00:00Z");
        if (process.platform !== "win32") await utimes(directory, oldTime, oldTime);
        const before = (await stat(directory, { bigint: true })).mtimeNs;
        deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: [], skipped: [] });
        if (process.platform !== "win32") equal((await stat(directory, { bigint: true })).mtimeNs, before);
        await rejects(stat(journal), { code: "ENOENT" });

        const foreign = JSON.stringify({ binding: "other-checkout", approved: [] });
        await writeFile(journal, foreign);
        await rejects(projectRetention.pending(cwd, "plans"), /another checkout or is damaged/);
        await rejects(projectRetention.confirm(cwd, "plans", [valid]), /another checkout or is damaged/);
        equal(await readFile(journal, "utf8"), foreign);

        const owned = JSON.stringify({ binding: legacyArchiveBinding(project.identity), approved: [] });
        await writeFile(journal, owned);
        equal(await projectRetention.pending(cwd, "plans"), undefined);
        equal((await projectRetention.previewPlans(cwd)).due[0]?.token, valid.token);
        equal(await readFile(journal, "utf8"), owned);
        deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: [], skipped: [] });
        await rejects(stat(journal), { code: "ENOENT" });
        equal((await checkoutPlanDocuments.open(cwd).archived("epic"))?.body, "# Epic");
    }));

test("an interrupted retained batch keeps its saved approvals ahead of malformed new input", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const first = await approve(cwd, "epic");
        const layout = await checkedProjectRuntimeLayout(cwd);
        const blocked = join(
            layout.selected.transitionJournalsDir,
            "retained-archive-prune",
            first.token,
            "family.json",
        );
        await mkdir(blocked, { recursive: true }); // Interrupt before creating the per-family intent.
        await rejects(projectRetention.confirm(cwd, "plans", [first]), { code: "EISDIR" });
        deepEqual(await projectRetention.pending(cwd, "plans"), [first]);
        await rm(blocked, { recursive: true });
        await writeArchive(cwd, "later", "# Later", "later-id");
        await cover(cwd, "later-id");
        const later = await approve(cwd, "later");
        deepEqual(await projectRetention.confirm(cwd, "plans", [later, { token: "stale", label: "Old approval" }]), {
            deleted: ["epic"],
            skipped: [],
        });
        equal((await checkoutPlanDocuments.open(cwd).archived("later"))?.body, "# Later");
        equal(await projectRetention.pending(cwd, "plans"), undefined);
    }));

test("an owner-bound older batch skips invalid tokens and replays its valid approval", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const valid = await approve(cwd, "epic");
        const project = projects.checkout.inspect(cwd);
        if (project.kind !== "existing") throw new Error("Missing legacy fixture.");
        const layout = await checkedProjectRuntimeLayout(cwd);
        const journal = join(layout.selected.transitionJournalsDir, "prune-retained-plans.json");
        const invalid = { token: "../stale", label: "Old approval" };
        const missing = { label: "Missing token" };
        const approved = [invalid, missing, valid];
        await mkdir(dirname(journal), { recursive: true });
        const foreign = JSON.stringify({ binding: "other-checkout", approved });
        await writeFile(journal, foreign);
        await rejects(projectRetention.confirm(cwd, "plans", [valid]), /another checkout or is damaged/);
        equal(await readFile(journal, "utf8"), foreign);
        equal((await checkoutPlanDocuments.open(cwd).archived("epic"))?.body, "# Epic");

        await writeFile(journal, JSON.stringify({ binding: legacyArchiveBinding(project.identity), approved }));
        deepEqual(await projectRetention.pending(cwd, "plans"), [
            { ...invalid, token: "" },
            { ...missing, token: "" },
            valid,
        ]);
        deepEqual(await projectRetention.confirm(cwd, "plans", []), {
            deleted: ["epic"],
            skipped: ["Old approval", "Missing token"],
        });
        equal(await projectRetention.pending(cwd, "plans"), undefined);
        await rejects(stat(join(cwd, "docs/plans/archived/epic.md")), { code: "ENOENT" });
    }));

test("a legacy approval without member evidence is skipped", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const root = join(cwd, "docs/plans/archived/epic.md");
        const child = join(cwd, "docs/plans/archived/epic/01-child.md");
        const original = await readFile(root);
        const saved = await readFile(child);
        const token = createHash("sha256")
            .update(
                JSON.stringify({
                    name: "epic",
                    planId: "epic-id",
                    archivedAt: "2026-08-01T00:00:00Z",
                    paths: ["docs/plans/archived/epic.md", "docs/plans/archived/epic/01-child.md"],
                }),
            )
            .digest("hex");
        deepEqual(await projectRetention.confirm(cwd, "plans", [{ token, label: "epic" }]), {
            deleted: [],
            skipped: ["epic"],
        });
        deepEqual(await readFile(child), saved);
        deepEqual(await readFile(root), original);
    }));

async function fileIdentity(path: string) {
    const info = await lstat(path, { bigint: true });
    return [info.dev, info.ino, info.birthtimeNs].join("/");
}

async function prepareInterruptedFamily(
    cwd: string,
    phase: "reserved" | "staging" | "committed",
    extra: ApprovedPrune[] = [],
) {
    const approved = await approve(cwd, "epic");
    const [unit] = await collectLegacyArchivedPlanUnits(cwd, { plans: new Set(), names: new Set() });
    const layout = await checkedProjectRuntimeLayout(cwd);
    const project = projects.checkout.inspect(cwd);
    if (project.kind !== "existing") throw new Error("Missing legacy fixture.");
    const binding = legacyArchiveBinding(project.identity);
    const archive = join(cwd, "docs/plans/archived");
    const root = join(archive, "epic.md");
    const child = join(archive, "epic", unit.children[0].name);
    const stage =
        phase === "reserved"
            ? join(archive, LEGACY_STAGE_PREFIX + crypto.randomUUID())
            : await mkdtemp(join(archive, LEGACY_STAGE_PREFIX));
    const authority =
        phase === "reserved"
            ? { archiveIdentity: await fileIdentity(archive) }
            : { stageIdentity: await fileIdentity(stage), childDirectoryIdentity: await fileIdentity(dirname(child)) };
    const journal = join(layout.selected.transitionJournalsDir, "retained-archive-prune", approved.token);
    await mkdir(journal, { recursive: true });
    await writeFile(
        join(layout.selected.transitionJournalsDir, "prune-retained-plans.json"),
        JSON.stringify({
            binding,
            approved: [approved, ...extra],
        }),
    );
    await writeFile(
        join(journal, "family.json"),
        JSON.stringify({
            binding,
            token: approved.token,
            phase,
            stage: basename(stage),
            ...authority,
            name: unit.name,
            parent: unit.parent,
            children: unit.children,
        }),
    );
    return { root, child, stage, archive, journal };
}

test(
    "archive confirmation writes its reservation before a denied staging mkdir",
    { skip: process.platform === "win32" || process.getuid?.() === 0 },
    () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const approved = await approve(cwd, "epic");
            const archive = join(cwd, "docs/plans/archived");
            const layout = await checkedProjectRuntimeLayout(cwd);
            const journal = join(
                layout.selected.transitionJournalsDir,
                "retained-archive-prune",
                approved.token,
                "family.json",
            );
            const parent = join(archive, "epic.md");
            const child = join(archive, "epic/01-child.md");
            const parentBytes = await readFile(parent);
            const childBytes = await readFile(child);
            const mode = (await stat(archive)).mode & 0o777;
            await chmod(archive, 0o555);
            try {
                await rejects(projectRetention.confirm(cwd, "plans", [approved]), { code: "EACCES", syscall: "mkdir" });
                const saved: { phase: string; stage: string; archiveIdentity: string; token: string } = JSON.parse(
                    await readFile(journal, "utf8"),
                );
                equal(saved.phase, "reserved");
                equal(saved.token, approved.token);
                equal(saved.archiveIdentity, await fileIdentity(archive));
                equal(saved.stage.startsWith(LEGACY_STAGE_PREFIX), true);
                await rejects(stat(join(archive, saved.stage)), { code: "ENOENT" });
                deepEqual(await readFile(parent), parentBytes);
                deepEqual(await readFile(child), childBytes);
                deepEqual(await projectRetention.pending(cwd, "plans"), [approved]);
            } finally {
                await chmod(archive, mode);
            }

            deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: ["epic"], skipped: [] });
            await rejects(stat(parent), { code: "ENOENT" });
            await rejects(stat(child), { code: "ENOENT" });
            deepEqual(await readdir(archive), []);
            equal(await projectRetention.pending(cwd, "plans"), undefined);
        }),
);

for (const crash of ["before mkdir", "after mkdir", "with unexpected files"]) {
    test(`an archive prune resumes a reservation interrupted ${crash}`, () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const { root, child, stage, archive } = await prepareInterruptedFamily(cwd, "reserved");
            const unrelated = await mkdtemp(join(archive, LEGACY_STAGE_PREFIX));
            const unexpected = join(stage, "notes.txt");
            if (crash !== "before mkdir") await mkdir(stage, { mode: 0o700 });
            if (crash === "with unexpected files") await writeFile(unexpected, "Keep this content.\n");

            deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: ["epic"], skipped: [] });
            await rejects(stat(root), { code: "ENOENT" });
            await rejects(stat(child), { code: "ENOENT" });
            if (crash === "with unexpected files") equal(await readFile(unexpected, "utf8"), "Keep this content.\n");
            else await rejects(stat(stage), { code: "ENOENT" });
            equal((await stat(unrelated)).isDirectory(), true);
            equal(await projectRetention.pending(cwd, "plans"), undefined);
        }));
}

for (const change of ["new policy", "unchanged family", "editor replacement", "moved child directory"]) {
    test(`interrupted legacy staging recovers with ${change}`, () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            const { root, child, stage, archive } = await prepareInterruptedFamily(cwd, "staging");
            const original = await readFile(root);
            const saved = await readFile(child);
            await rename(root, join(stage, "0"));
            await rename(child, join(stage, "1"));
            if (change === "new policy")
                await setCustomSetting("plans", { archiveRetentionDays: 0, archiveKeepLast: 1 }, "project", cwd);
            if (change === "editor replacement") await writeArchive(cwd, "epic", "# Editor replacement", "new-id");
            if (change === "moved child directory") await rename(dirname(child), join(archive, "moved-epic"));
            const replacement = change === "editor replacement" ? await readFile(root) : undefined;
            const result = await projectRetention.confirm(cwd, "plans", []);
            if (change === "unchanged family") {
                deepEqual(result, { deleted: ["epic"], skipped: [] });
                await rejects(stat(root), { code: "ENOENT" });
                await rejects(stat(child), { code: "ENOENT" });
            } else {
                deepEqual(result, { deleted: [], skipped: ["epic"] });
                deepEqual(await readFile(root), replacement ?? original);
                if (change === "moved child directory" || change === "editor replacement") {
                    const recovered = join(
                        archive,
                        ".wld-recovered-archive-" + basename(stage).slice(LEGACY_STAGE_PREFIX.length),
                    );
                    if (change === "editor replacement") {
                        deepEqual(await readFile(join(recovered, "member-0.md")), original);
                        deepEqual(await readFile(child), saved);
                    } else {
                        deepEqual(await readFile(join(recovered, "member-1.md")), saved);
                        await rejects(stat(child), { code: "ENOENT" });
                    }
                } else deepEqual(await readFile(child), saved);
            }
            equal(await projectRetention.pending(cwd, "plans"), undefined);
        }));
}

for (const phase of ["staging", "committed"] as const) {
    test(`legacy ${phase} replay preserves an extra staging file and continues the approved batch`, () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            await writeArchive(cwd, "later", "# Other approved archive", "later-id");
            await cover(cwd, "later-id");
            const { root, child, stage, archive } = await prepareInterruptedFamily(cwd, phase, [
                await approve(cwd, "later"),
            ]);
            await rename(root, join(stage, "0"));
            await rename(child, join(stage, "1"));
            const extra = join(stage, ".DS_Store");
            await writeFile(extra, "Extra staging content.\n");

            deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: ["epic", "later"], skipped: [] });
            equal(await readFile(extra, "utf8"), "Extra staging content.\n");
            deepEqual(await readdir(stage), [".DS_Store"]);
            await rejects(stat(root), { code: "ENOENT" });
            await rejects(stat(child), { code: "ENOENT" });
            await rejects(stat(join(archive, "later.md")), { code: "ENOENT" });
            equal(await projectRetention.pending(cwd, "plans"), undefined);
        }));
}

test("a recovery-looking filename with no cleanup receipt stays in staging", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        await writeArchive(cwd, "later", "# Other approved archive", "later-id");
        await cover(cwd, "later-id");
        const { root, child, stage, archive } = await prepareInterruptedFamily(cwd, "committed", [
            await approve(cwd, "later"),
        ]);
        await rename(root, join(stage, "0"));
        await rename(child, join(stage, "1"));
        const name = `RunWield recovered copy ${crypto.randomUUID()}.md`;
        const unrelated = join(stage, name);
        await writeFile(unrelated, "Unrelated file.\n");
        const identity = await fileIdentity(unrelated);
        const recovery = join(archive, ".wld-recovered-archive-" + basename(stage).slice(LEGACY_STAGE_PREFIX.length));
        await mkdir(recovery);
        const collision = join(recovery, name);
        await writeFile(collision, "Existing recovery file.\n");

        deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: ["epic", "later"], skipped: [] });
        deepEqual(await readdir(stage), [name]);
        equal(await readFile(unrelated, "utf8"), "Unrelated file.\n");
        equal(await fileIdentity(unrelated), identity);
        equal(await readFile(collision, "utf8"), "Existing recovery file.\n");
        await rejects(stat(join(archive, "later.md")), { code: "ENOENT" });
        equal(await projectRetention.pending(cwd, "plans"), undefined);
    }));

test("legacy confirmation pins a newly active child with an explicit parent in another path", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        const original = await readFile(join(cwd, "docs/plans/archived/epic.md"));
        const approved = await approve(cwd, "epic");
        await writeFile(
            join(cwd, "docs/plans/other-child.md"),
            injectFrontMatter("# New child", {
                status: "draft",
                classification: "PLANNED_CHANGE",
                planId: "active-elsewhere",
                parentPlan: "epic",
            }),
        );
        deepEqual((await projectRetention.previewPlans(cwd)).due, []);
        deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), { deleted: [], skipped: ["epic"] });
        deepEqual(await readFile(join(cwd, "docs/plans/archived/epic.md")), original);
    }));

async function registerRunningChild(cwd: string, name: string, parent: string) {
    const worktree = join(cwd, "running-attempt");
    await git(cwd, ["worktree", "add", "-b", "running-attempt", worktree]);
    const planPath = `docs/plans/${name}.md`;
    const plan = join(worktree, planPath);
    await mkdir(dirname(plan), { recursive: true });
    await writeFile(
        plan,
        injectFrontMatter("# Running child", {
            status: "in_progress",
            classification: "PLANNED_CHANGE",
            planId: "running-child-id",
            parentPlan: parent,
        }),
    );
    await addEntry(cwd, {
        id: "running-attempt",
        planName: name,
        planId: "running-child-id",
        baseBranch: "main",
        baseRef: "main",
        baseCommit: await git(cwd, ["rev-parse", "HEAD"]),
        branch: "running-attempt",
        path: worktree,
        status: "active",
        createdAt: "2026-08-01",
        updatedAt: "2026-08-01",
    });
    return { worktree, planPath };
}

for (const [name, parent] of [
    ["epic/running-child", "epic"],
    ["flat-running-child", "epic-id"],
]) {
    test(`retention protects the archived Epic while ${name} is running only in its execution checkout`, () =>
        withLegacyArchive(async (cwd) => {
            await seedFamily(cwd);
            await writeArchive(cwd, "solo", "# Unrelated archive", "solo-id");
            await cover(cwd, "solo-id");
            const archive = join(cwd, "docs/plans/archived/epic.md");
            const original = await readFile(archive);
            const approved = await approve(cwd, "epic");
            const planPath = `docs/plans/${name}.md`;
            const saved = join(cwd, planPath);
            await mkdir(dirname(saved), { recursive: true });
            await writeFile(saved, injectFrontMatter("# Saved child", { status: "draft", planId: "running-child-id" }));
            await registerRunningChild(cwd, name, parent);
            await rm(saved);

            deepEqual(
                (await projectRetention.previewPlans(cwd)).due.map((unit) => unit.name),
                ["solo"],
            );
            deepEqual(await projectRetention.confirm(cwd, "plans", [approved]), { deleted: [], skipped: ["epic"] });
            deepEqual(await readFile(archive), original);
        }));
}

test("retention uses Git evidence for a missing checkout and keeps archives when the relationship is unresolved", () =>
    withLegacyArchive(async (cwd) => {
        await seedFamily(cwd);
        await writeArchive(cwd, "solo", "# Unrelated archive", "solo-id");
        await cover(cwd, "solo-id");
        const epic = await approve(cwd, "epic");
        const solo = await approve(cwd, "solo");
        const { worktree, planPath } = await registerRunningChild(cwd, "flat-running-child", "epic");
        await git(worktree, ["add", "--", planPath]);
        await git(worktree, ["commit", "-m", "Retain the running child"]);
        await git(cwd, ["worktree", "remove", worktree]);
        await rejects(stat(worktree), { code: "ENOENT" });
        const resolved = await projectRetention.previewPlans(cwd);
        deepEqual(
            resolved.due.map((unit) => unit.name),
            ["solo"],
        );
        deepEqual(await projectRetention.confirm(cwd, "plans", [epic]), { deleted: [], skipped: ["epic"] });
        await git(cwd, ["branch", "-f", "running-attempt", "main"]);
        const unresolved = await projectRetention.previewPlans(cwd);
        deepEqual(unresolved.due, []);
        deepEqual(
            unresolved.ineligible.map((unit) => unit.name),
            ["epic", "solo"],
        );
        deepEqual(await projectRetention.confirm(cwd, "plans", [solo]), { deleted: [], skipped: ["solo"] });
        equal((await checkoutPlanDocuments.open(cwd).archived("epic"))?.body, "# Epic");
        equal((await checkoutPlanDocuments.open(cwd).archived("solo"))?.body, "# Unrelated archive");
        await rejects(stat(worktree), { code: "ENOENT" });
    }));

for (const scenario of ["detached edit", "detached edit with a replacement", "replacement after settled cleanup"]) {
    test(
        `legacy native cleanup handles a ${scenario}`,
        { skip: process.platform !== "linux" && process.platform !== "darwin" },
        () =>
            withLegacyArchive(async (cwd) => {
                await seedFamily(cwd);
                await writeArchive(cwd, "later", "# Other approved archive", "later-id");
                await cover(cwd, "later-id");
                const { root, child, stage, archive, journal } = await prepareInterruptedFamily(cwd, "committed", [
                    await approve(cwd, "later"),
                ]);
                const staged = join(stage, "1");
                await rename(root, join(stage, "0"));
                await rename(child, staged);
                const approvedIdentity = await fileIdentity(staged);
                const approvedBytes = await readFile(staged);
                const digest = createHash("sha256").update(approvedBytes).digest("hex");
                const receipt = join(journal, "file-1.json");
                const pinned = join(cwd, "editor-link.md");
                const editor = await open(staged, "r+");
                const changed = "Editor changed the already detached inode.\n";
                const replacement = "Another save in the original slot.\n";
                try {
                    // Capture a real native receipt while keeping its inode reachable.
                    await link(staged, pinned);
                    await removeContainedCopy(stage, staged, digest, receipt, { expectedIdentity: approvedIdentity });
                    const saved: { stageId: string; settled: boolean } = JSON.parse(await readFile(receipt, "utf8"));
                    equal(saved.settled, true);
                    await rejects(stat(staged), { code: "ENOENT" });
                    const detachedName = `RunWield recovered copy ${saved.stageId}.md`;
                    const detached = join(stage, detachedName);
                    if (scenario === "replacement after settled cleanup") {
                        // A file at the receipt's former path can match the approved bytes and still
                        // belong to a different inode.
                        await writeFile(detached, approvedBytes);
                        const unrelatedIdentity = await fileIdentity(detached);
                        equal(unrelatedIdentity === approvedIdentity, false);
                        deepEqual(await projectRetention.confirm(cwd, "plans", []), {
                            deleted: ["epic", "later"],
                            skipped: [],
                        });
                        deepEqual(await readdir(stage), [detachedName]);
                        deepEqual(await readFile(detached), approvedBytes);
                        equal(await fileIdentity(detached), unrelatedIdentity);
                        await rejects(stat(child), { code: "ENOENT" });
                    } else {
                        // Recreate the interruption after detachment and change the still-open inode.
                        await rename(pinned, detached);
                        await writeFile(receipt, JSON.stringify({ ...saved, settled: false }));
                        equal(await fileIdentity(detached), approvedIdentity);
                        await editor.truncate(0);
                        await editor.writeFile(changed);
                        equal(await readFile(detached, "utf8"), changed);
                        const conflicting = scenario === "detached edit with a replacement";
                        if (conflicting) await writeFile(staged, replacement);

                        deepEqual(await projectRetention.confirm(cwd, "plans", []), {
                            deleted: ["later"],
                            skipped: ["epic"],
                        });
                        if (conflicting) {
                            equal(await readFile(child, "utf8"), replacement);
                            deepEqual(await readdir(stage), [detachedName]);
                            equal(await readFile(detached, "utf8"), changed);
                            equal(await fileIdentity(detached), approvedIdentity);
                        } else {
                            equal(await readFile(child, "utf8"), changed);
                            equal(await fileIdentity(child), approvedIdentity);
                            await rejects(stat(stage), { code: "ENOENT" });
                        }
                    }
                    await rejects(stat(join(archive, "later.md")), { code: "ENOENT" });
                    equal(await projectRetention.pending(cwd, "plans"), undefined);
                } finally {
                    await editor.close();
                }
            }),
    );
}

for (const childName of ["01-child", "c".repeat(252)]) {
    const longName = childName.length > 8;
    test(
        `committed legacy recovery preserves an editor's changed inode with a ${longName ? "255-byte" : "short"} child filename`,
        { skip: longName && process.platform === "win32" },
        () =>
            withLegacyArchive(async (cwd) => {
                await seedFamily(cwd, childName);
                await writeArchive(cwd, "later", "# Other approved archive", "later-id");
                await cover(cwd, "later-id");
                const { root, child, stage, archive } = await prepareInterruptedFamily(cwd, "committed", [
                    await approve(cwd, "later"),
                ]);
                const editing = await open(child, "r+");
                try {
                    await rename(root, join(stage, "0"));
                    await rename(child, join(stage, "1"));
                    await editing.truncate(0);
                    await editing.writeFile("newer bytes through original file handle");
                } finally {
                    await editing.close();
                }
                await writeArchive(cwd, "epic/" + childName, "# Another save", "another-id");
                const otherSave = await readFile(child);
                deepEqual(await projectRetention.confirm(cwd, "plans", []), { deleted: ["later"], skipped: ["epic"] });
                const recovered = join(
                    archive,
                    ".wld-recovered-archive-" + basename(stage).slice(LEGACY_STAGE_PREFIX.length),
                );
                equal(
                    await readFile(join(recovered, "member-1.md"), "utf8"),
                    "newer bytes through original file handle",
                );
                deepEqual(await readFile(child), otherSave);
                await rejects(stat(join(archive, "later.md")), { code: "ENOENT" });
                equal(await projectRetention.pending(cwd, "plans"), undefined);
            }),
    );
}
