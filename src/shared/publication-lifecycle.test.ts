import { retainedPublicationCopiesForCheckout } from "@runwield/plans/publication-copies";
import { workRecords } from "@runwield/plans/work-records";
import { projects } from "@runwield/projects";
import { withWorkRecordOwner } from "@runwield/plans/work-record-files";
import { restoreWorkRecordDocument } from "./work-records/store.ts";
import { mkdir as fsMkdir, readFile as fsReadFile, rm as fsRm, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { assertEquals, assertRejects, assertStringIncludes } from "../testing/assertions.ts";
import { join } from "node:path";
import { defineGitFixture, git } from "./git-test-fixture.ts";
import { parsePlanFrontMatter } from "@runwield/plans/format";
import { finalizeLocalPublicationLifecycle, recoverLocalPublicationLifecycle } from "./publication-lifecycle.ts";

const planId = "11111111-1111-4111-8111-111111111111";
const recordId = "22222222-2222-4222-8222-222222222222";
const planPath = "docs/plans/feature.md";
const recordPath = "docs/work-records/feature.md";
const fixture = defineGitFixture(async (root) => {
    await fsMkdir(join(root, "docs/plans"), { recursive: true });
    await fsMkdir(join(root, "docs/work-records"), { recursive: true });
    await fsWriteFile(
        join(root, planPath),
        `---\nplanId: ${planId}\nclassification: PLANNED_CHANGE\nstatus: reviewed\nworkRecord:\n  status: generated\n  recordId: ${recordId}\n  path: ${recordPath}\n---\n# Feature\n`,
    );
    await fsWriteFile(
        join(root, recordPath),
        workRecords.documents.format(
            {
                kind: "work_record",
                recordId,
                status: "pending_verification",
                scope: "planned_change",
                origin: "internal",
                completionMode: "verified",
                createdAt: "2026-01-01T00:00:00.000Z",
                provenance: { sourcePlans: [planId] },
            },
            "# Feature\n\n## Summary\n\nSearch results use a local cache.\n\n## Out of Scope\n\nThis work does not include keyboard navigation.\n",
        ),
    );
    await git(root, ["add", "."]);
    await git(root, ["commit", "-m", "Reviewed candidate with pending record"]);
});

async function configureWorkRecordCleanFilter(root: string): Promise<void> {
    await git(root, [
        "config",
        "filter.records.clean",
        `sed -e 's/^status: "approved"$/status: approved/' -e "s/^status: 'approved'$/status: approved/" -e 's/^status: "superseded"$/status: superseded/'`,
    ]);
    await fsWriteFile(join(root, "docs/work-records/.gitattributes"), "*.md filter=records\n");
    await git(root, ["add", "docs/work-records/.gitattributes"]);
    await git(root, ["commit", "-m", "Normalize approved and superseded Work Record statuses"]);
}

for (const autocrlf of [false, true]) {
    for (const checkedOut of [true, false]) {
        test(`local delivery finalizes exactly its target branch (checked out: ${checkedOut}, autocrlf: ${autocrlf})`, async () => {
            const root = await fixture.checkout();
            try {
                await git(root, ["config", "core.autocrlf", String(autocrlf)]);
                const candidate = await git(root, ["rev-parse", "HEAD"]);
                const target = checkedOut ? "main" : "release/next";
                if (!checkedOut) await git(root, ["branch", target]);
                const before = await fsReadFile(join(root, planPath), "utf8");
                await fsWriteFile(join(root, "personal-note.txt"), "Keep me\n");
                const delivered = await finalizeLocalPublicationLifecycle(root, target, "feature", candidate, [
                    planPath,
                ]);
                assert(delivered !== candidate);
                assertEquals(
                    parsePlanFrontMatter(await git(root, ["show", `${target}:${planPath}`])).attrs.status,
                    "verified",
                );
                assertEquals(
                    workRecords.documents.parse(await git(root, ["show", `${target}:${recordPath}`])).attrs.status,
                    "approved",
                );
                const finalized = workRecords.documents.parse(await git(root, ["show", `${target}:${recordPath}`]));
                const sealed = workRecords.documents.parse(await git(root, ["show", `${candidate}:${recordPath}`]));
                assertEquals(finalized.body, sealed.body);
                assertEquals(finalized.body.includes(candidate), false);
                assertEquals(finalized.body.includes("Historical pre-publication notes"), false);
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).isFinalized(
                        delivered,
                        "feature",
                        planId,
                        candidate,
                        [planPath],
                        target,
                    ),
                    true,
                );
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).isFinalized(
                        candidate,
                        "feature",
                        planId,
                        candidate,
                        [planPath],
                    ),
                    false,
                );
                assertEquals(await fsReadFile(join(root, "personal-note.txt"), "utf8"), "Keep me\n");
                if (!checkedOut) {
                    assertEquals(await git(root, ["rev-parse", "main"]), candidate);
                    assertEquals(await fsReadFile(join(root, planPath), "utf8"), before);
                }
                assertEquals(
                    await finalizeLocalPublicationLifecycle(root, target, "feature", candidate, [planPath]),
                    delivered,
                );
            } finally {
                await fsRm(root, { recursive: true });
            }
        });
    }
}

for (const secondWorktree of [false, true]) {
    for (const staged of [false, true]) {
        for (const path of [planPath, recordPath]) {
            test(`local metadata edits pause before moving the target (second worktree: ${secondWorktree}, staged: ${staged}, path: ${path})`, async () => {
                const root = await fixture.checkout();
                try {
                    const candidate = await git(root, ["rev-parse", "HEAD"]);
                    const checkout = secondWorktree ? join(root, "target checkout") : root;
                    const target = secondWorktree ? "release/next" : "main";
                    if (secondWorktree) await git(root, ["worktree", "add", "-b", target, checkout]);
                    const edited = `${await fsReadFile(join(checkout, path), "utf8")}\nUser note\n`;
                    await fsWriteFile(join(checkout, path), edited);
                    if (staged) await git(checkout, ["add", "--", path]);
                    const index = await git(checkout, ["show", `:${path}`]);
                    const failure = await assertRejects(
                        () => finalizeLocalPublicationLifecycle(root, target, "feature", candidate, [planPath]),
                        Error,
                        "Preserved edited delivery metadata",
                    );
                    assertEquals(await git(root, ["rev-parse", `refs/heads/${target}`]), candidate);
                    assertEquals(await fsReadFile(join(checkout, path), "utf8"), edited);
                    assertEquals(await git(checkout, ["show", `:${path}`]), index);
                    assert("mergeFailureKind" in failure);
                    assertEquals(failure.mergeFailureKind, "primary_checkout_dirty");
                    assert("blockingPaths" in failure);
                    assertEquals(failure.blockingPaths, [path]);
                } finally {
                    await fsRm(root, { recursive: true });
                }
            });
        }
    }
}

test("local delivery lists all metadata blockers through retries", async () => {
    const root = await fixture.checkout();
    try {
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        for (const path of [planPath, recordPath]) {
            await fsWriteFile(join(root, path), `${await fsReadFile(join(root, path), "utf8")}\nUser note\n`);
        }
        await git(root, ["add", "--", planPath]);
        for (let attempt = 0; attempt < 2; attempt++) {
            const failure = await assertRejects(
                () => finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]),
                Error,
                "Preserved edited delivery metadata",
            );
            assert("blockingPaths" in failure);
            assertEquals(failure.blockingPaths, [planPath, recordPath]);
            assertEquals(await git(root, ["rev-parse", "HEAD"]), candidate);
            assertStringIncludes(await fsReadFile(join(root, planPath), "utf8"), "User note");
            assertStringIncludes(await fsReadFile(join(root, recordPath), "utf8"), "User note");
        }
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("local delivery refreshes the target branch in a second worktree", async () => {
    const root = await fixture.checkout();
    try {
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        const checkout = join(root, "target checkout");
        await git(root, ["worktree", "add", "-b", "release/next", checkout]);
        const delivered = await finalizeLocalPublicationLifecycle(root, "release/next", "feature", candidate, [
            planPath,
        ]);
        assert(delivered !== candidate);
        assertEquals(await git(checkout, ["rev-parse", "HEAD"]), delivered);
        assertEquals(await git(checkout, ["status", "--porcelain"]), "");
        assertEquals(parsePlanFrontMatter(await fsReadFile(join(checkout, planPath), "utf8")).attrs.status, "verified");
        assertEquals(await git(root, ["rev-parse", "HEAD"]), candidate);
        assertEquals(
            await finalizeLocalPublicationLifecycle(root, "release/next", "feature", candidate, [planPath]),
            delivered,
        );
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("metadata recovery settles an interrupted checkout refresh and preserves subsequent user edits", async () => {
    const root = await fixture.checkout();
    try {
        await git(root, ["config", "core.autocrlf", "true"]);
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        await finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]);
        // Simulate the filesystem/index state immediately after update-ref but before refresh.
        await git(root, ["restore", "--source=HEAD^", "--staged", "--worktree", "--", planPath, recordPath]);
        await recoverLocalPublicationLifecycle(root, "main", candidate);
        assertEquals(await git(root, ["status", "--porcelain"]), "");
        const edited = `${await fsReadFile(join(root, recordPath), "utf8")}\nUser note\n`;
        await fsWriteFile(join(root, recordPath), edited);
        await assertRejects(() => recoverLocalPublicationLifecycle(root, "main", candidate), Error, "Preserved edited");
        assertEquals(await fsReadFile(join(root, recordPath), "utf8"), edited);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("record changes outside the sealed candidate cannot be approved and leave Plan untouched", async () => {
    const root = await fixture.checkout();
    try {
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        const plan = await fsReadFile(join(root, planPath), "utf8");
        await fsWriteFile(
            join(root, recordPath),
            `${await fsReadFile(join(root, recordPath), "utf8")}\nUnreviewed claim\n`,
        );
        await assertRejects(
            () => retainedPublicationCopiesForCheckout(root).finalize("feature", candidate, [planPath]),
            Error,
            "outside its sealed publication",
        );
        assertEquals(await fsReadFile(join(root, planPath), "utf8"), plan);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("already published legacy metadata still proves delivery without rewriting history", async () => {
    const root = await fixture.checkout();
    try {
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        const plan = await fsReadFile(join(root, planPath), "utf8");
        const record = workRecords.documents.parse(await fsReadFile(join(root, recordPath), "utf8"));
        await fsWriteFile(join(root, planPath), plan.replace("status: reviewed", "status: verified"));
        await fsWriteFile(
            join(root, recordPath),
            workRecords.documents.format({ ...record.attrs, status: "approved" }, record.body),
        );
        await git(root, ["add", "docs"]);
        await git(root, ["commit", "-m", "legacy publication"]);
        const published = await git(root, ["rev-parse", "HEAD"]);
        assert(
            await retainedPublicationCopiesForCheckout(root).isFinalized(
                published,
                "feature",
                planId,
                candidate,
                [planPath],
                "main",
            ),
        );
        assertEquals(await git(root, ["rev-parse", "HEAD"]), published);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("publication recovery rejects exact approval of a Work Record with the wrong sealed identity", async () => {
    const root = await fixture.checkout();
    try {
        const plan = await fsReadFile(join(root, planPath), "utf8");
        await fsWriteFile(join(root, planPath), plan.replace(recordId, "33333333-3333-4333-8333-333333333333"));
        await git(root, ["add", "--", planPath]);
        await git(root, ["commit", "-m", "Seal a Plan that points at a different Work Record identity"]);
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        await fsWriteFile(
            join(root, planPath),
            (await fsReadFile(join(root, planPath), "utf8")).replace("status: reviewed", "status: verified"),
        );
        const record = workRecords.documents.parse(await fsReadFile(join(root, recordPath), "utf8"));
        await fsWriteFile(
            join(root, recordPath),
            workRecords.documents.format({ ...record.attrs, status: "approved" }, record.body),
        );
        await git(root, ["add", "--", planPath, recordPath]);
        await git(root, ["commit", "-m", "Approve the wrong Work Record"]);
        assertEquals(
            await retainedPublicationCopiesForCheckout(root).isFinalized(
                await git(root, ["rev-parse", "HEAD"]),
                "feature",
                planId,
                candidate,
                [planPath],
                "main",
            ),
            false,
        );
    } finally {
        await fsRm(root, { recursive: true });
    }
});

for (const field of ["identity", "source Plan"] as const) {
    for (const correction of [true, false]) {
        test(`publication recovery rejects a clean filter that ${correction ? "fixes" : "corrupts"} the Work Record's ${field}`, async () => {
            const root = await fixture.checkout();
            try {
                await configureWorkRecordCleanFilter(root);
                const expectedId = field === "identity" ? recordId : planId;
                const wrongId = "33333333-3333-4333-8333-333333333333";
                const sealedId = correction ? wrongId : expectedId;
                const targetId = correction ? expectedId : wrongId;
                await git(root, [
                    "config",
                    "filter.records.clean",
                    `sed -e ':a' -e 'N' -e '$!ba' -e '/status: "approved"/s/${sealedId}/${targetId}/g'`,
                ]);
                if (correction) {
                    const record = await fsReadFile(join(root, recordPath), "utf8");
                    await fsWriteFile(join(root, recordPath), record.replace(expectedId, sealedId));
                    await git(root, ["add", "--", recordPath]);
                    await git(root, ["commit", "-m", "Seal a mismatched Work Record"]);
                }
                const candidate = await git(root, ["rev-parse", "HEAD"]);
                const sealed = workRecords.documents.parse(await git(root, ["show", `${candidate}:${recordPath}`]));
                assertEquals(sealed.attrs.recordId, field === "identity" ? sealedId : recordId);
                assertEquals(sealed.attrs.provenance?.sourcePlans, [field === "source Plan" ? sealedId : planId]);

                const plan = await fsReadFile(join(root, planPath), "utf8");
                await fsWriteFile(join(root, planPath), plan.replace("status: reviewed", "status: verified"));
                await fsWriteFile(
                    join(root, recordPath),
                    workRecords.documents.format({ ...sealed.attrs, status: "approved" }, sealed.body),
                );
                const expectedBlob = await git(root, ["hash-object", `--path=${recordPath}`, recordPath]);
                await git(root, ["add", "--", planPath, recordPath]);
                await git(root, ["commit", "-m", "Commit the filtered approval"]);
                const target = await git(root, ["rev-parse", "HEAD"]);
                assertEquals(await git(root, ["rev-parse", `${target}:${recordPath}`]), expectedBlob);
                const approved = workRecords.documents.parse(await git(root, ["show", `${target}:${recordPath}`]));
                assertEquals(approved.attrs.recordId, field === "identity" ? targetId : recordId);
                assertEquals(approved.attrs.provenance?.sourcePlans, [field === "source Plan" ? targetId : planId]);
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).isFinalized(
                        target,
                        "feature",
                        planId,
                        candidate,
                        [planPath],
                        "main",
                    ),
                    false,
                );
            } finally {
                await fsRm(root, { recursive: true });
            }
        });
    }
}

test("publication recovery checks the committed blob against the clean-filtered sealed Work Record", async () => {
    const root = await fixture.checkout();
    try {
        await configureWorkRecordCleanFilter(root);
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        const published = await finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]);
        const blob = await git(root, ["show", `${published}:${recordPath}`]);
        assertStringIncludes(blob, "\nstatus: approved\n");
        assertEquals(
            await finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]),
            published,
        );

        const check = (commit: string) =>
            retainedPublicationCopiesForCheckout(root).isFinalized(
                commit,
                "feature",
                planId,
                candidate,
                [planPath],
                "main",
            );
        const attributePath = "docs/work-records/.gitattributes";
        await fsWriteFile(join(root, attributePath), "*.md -filter\n");
        await git(root, ["add", attributePath]);
        assertEquals(await check(published), true);
        await git(root, ["restore", "--source=HEAD", "--staged", "--worktree", "--", attributePath]);

        const cleanFilter = await git(root, ["config", "--get", "filter.records.clean"]);
        await git(root, ["config", "--unset", "filter.records.clean"]);
        assertEquals(await check(published), false);
        await git(root, ["config", "filter.records.clean", cleanFilter]);

        // Staging with the filter disabled can commit a valid record whose bytes
        // only appear to match if the verifier runs the filter on the stored blob too.
        await fsWriteFile(
            join(root, recordPath),
            `${blob.replace("\nstatus: approved\n", "\nstatus: 'approved'\n")}\n`,
        );
        await git(root, ["-c", "filter.records.clean=", "add", "--", recordPath]);
        await git(root, ["commit", "-m", "Store an alternate unfiltered Work Record encoding"]);
        assertEquals(await check(await git(root, ["rev-parse", "HEAD"])), false);

        await fsWriteFile(join(root, recordPath), `${blob}\n\nUnreviewed claim.\n`);
        await git(root, ["add", "--", recordPath]);
        await git(root, ["commit", "-m", "Alter the Work Record prose"]);
        assertEquals(await check(await git(root, ["rev-parse", "HEAD"])), false);
    } finally {
        await fsRm(root, { recursive: true });
    }
});

for (const { edited, cleanFilter } of [
    { edited: false, cleanFilter: false },
    { edited: false, cleanFilter: true },
    { edited: true, cleanFilter: false },
]) {
    test(`publication retry preserves an exact legacy wrapper (edited: ${edited}, clean filter: ${cleanFilter})`, async () => {
        const root = await fixture.checkout();
        try {
            if (cleanFilter) await configureWorkRecordCleanFilter(root);
            const candidate = await git(root, ["rev-parse", "HEAD"]);
            const original = workRecords.documents.parse(await fsReadFile(join(root, recordPath), "utf8"));
            const legacyBody = [
                `# ${original.title}`,
                "",
                "## Summary",
                "",
                "Delivery metadata has been finalized for this validated change.",
                `Candidate containing the implementation and draft record: \`${candidate}\`.`,
                "Delivery destination: `main`.",
                "This record accompanies the delivery commit. The publication receipt confirms whether that commit reached its destination; this metadata alone does not prove a remote push or a merge into another branch.",
                "",
                "Validation scope is the configured workflow gate. See the delivery card's test results for the actual command output; no additional or full test suite is claimed here.",
                "",
                "## Historical pre-publication notes",
                "",
                "The recorder draft below is preserved verbatim as historical context. Its publication-pending and outstanding-validation statements describe the earlier snapshot, not the current delivery status. Implementation details, deviations and deferred work remain available here; consult the delivery evidence for final validation outcomes.",
                "",
                ...original.body.split("\n").map((line) => `> ${line}`),
                ...(edited ? ["Unreviewed claim."] : []),
            ].join("\n");
            const legacy = workRecords.documents.format({ ...original.attrs, status: "approved" }, legacyBody);
            await fsWriteFile(join(root, recordPath), legacy);
            if (edited) {
                await assertRejects(
                    () => retainedPublicationCopiesForCheckout(root).finalize("feature", candidate, [planPath], "main"),
                    Error,
                    "outside its sealed publication",
                );
                assertEquals(
                    parsePlanFrontMatter(await fsReadFile(join(root, planPath), "utf8")).attrs.status,
                    "reviewed",
                );
            } else {
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).finalize("feature", candidate, [planPath], "main"),
                    [planPath],
                );
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).finalize("feature", candidate, [planPath], "main"),
                    [],
                );
                await git(root, ["add", "docs"]);
                await git(root, ["commit", "-m", "Historical wrapper publication"]);
                const published = await git(root, ["rev-parse", "HEAD"]);
                assertEquals(
                    await retainedPublicationCopiesForCheckout(root).isFinalized(
                        published,
                        "feature",
                        planId,
                        candidate,
                        [planPath],
                        "main",
                    ),
                    true,
                );
            }
            assertEquals(await fsReadFile(join(root, recordPath), "utf8"), legacy);
        } finally {
            await fsRm(root, { recursive: true });
        }
    });
}

test("publication supersession reads sealed checkout copies without touching the personal owner", async () => {
    const root = await fixture.checkout();
    try {
        await configureWorkRecordCleanFilter(root);
        const admitted = await projects.checkout.admit(root);
        assert(admitted.kind === "existing");
        const predecessorId = "33333333-3333-4333-8333-333333333333";
        const successor = workRecords.documents.parse(await fsReadFile(join(root, recordPath), "utf8"));
        const priorAttrs = { ...successor.attrs, recordId: predecessorId, status: "approved" as const };
        await fsWriteFile(
            join(root, "docs/work-records/prior.md"),
            workRecords.documents.format(
                priorAttrs,
                "# Published predecessor\n\n## Summary\n\nDelivered before this change.\n",
            ),
        );
        await fsWriteFile(
            join(root, recordPath),
            workRecords.documents.format({ ...successor.attrs, supersedes: predecessorId }, successor.body),
        );
        await git(root, ["add", "docs/work-records"]);
        await git(root, ["commit", "-m", "Seal successor and predecessor"]);
        const candidate = await git(root, ["rev-parse", "HEAD"]);
        await withWorkRecordOwner(root, admitted.identity, async () => {
            const personal = await restoreWorkRecordDocument(
                root,
                priorAttrs,
                "# Personal predecessor stays unchanged\n\n## Summary\n\nIndependent personal owner.\n",
                { fileName: "prior.md" },
            );
            const before = await fsReadFile(personal.path, "utf8");
            const published = await finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]);
            assertEquals(
                await finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]),
                published,
            );
            assertEquals(
                await retainedPublicationCopiesForCheckout(root).isFinalized(
                    published,
                    "feature",
                    planId,
                    candidate,
                    [planPath],
                    "main",
                ),
                true,
            );
            assertEquals(await fsReadFile(personal.path, "utf8"), before);
        });
        const predecessor = workRecords.documents.parse(
            await fsReadFile(join(root, "docs/work-records/prior.md"), "utf8"),
        );
        assertEquals(predecessor.attrs.status, "superseded");
        assertEquals(predecessor.attrs.supersededBy, recordId);
        assertStringIncludes(predecessor.body, "Published predecessor");
    } finally {
        await fsRm(root, { recursive: true });
    }
});
