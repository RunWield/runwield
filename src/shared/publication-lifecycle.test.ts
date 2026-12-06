import { retainedPublicationCopiesForCheckout } from "@runwield/plans/publication-copies";
import { workRecords } from "@runwield/plans/work-records";
import { projects } from "@runwield/projects";
import { withWorkRecordOwner } from "@runwield/plans/work-record-files";
import { restoreWorkRecordDocument } from "@runwield/plans/work-record-store";
import {
    chmod as fsChmod,
    lstat as fsLstat,
    mkdir as fsMkdir,
    mkdtemp as fsMkdtemp,
    readFile as fsReadFile,
    readdir as fsReaddir,
    realpath as fsRealpath,
    rename as fsRename,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import { test } from "node:test";
import { ok as assert } from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import process from "node:process";
import { assertEquals, assertRejects, assertStringIncludes } from "../testing/assertions.ts";
import { withProcessGlobalTestLock } from "../testing/process-global-lock.ts";
import { runtimeSourceArgs } from "../testing/runtime-source-args.ts";
import {
    removeExecutableFixtureDirectory,
    writeRuntimeExecutableFixture,
} from "../testing/runtime-executable-fixture.ts";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { defineGitFixture, git } from "./git-test-fixture.ts";
import { parsePlanFrontMatter } from "@runwield/plans/format";
import {
    finalizeLocalPublicationLifecycle,
    recoverLocalPublicationLifecycle,
} from "@runwield/workflow/publication-lifecycle";
import { enterProjectRuntime, inspectProjectRuntimeReadAccess } from "@runwield/project-runtime/layout";
import { ownPublicationMetadataCheckout } from "@runwield/project-runtime/publication-git";

const planId = "11111111-1111-4111-8111-111111111111";
const recordId = "22222222-2222-4222-8222-222222222222";
const planPath = "docs/plans/feature.md";
const recordPath = "docs/work-records/feature.md";
interface GitTraceEvent {
    event: string;
    argv?: string[];
}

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

test("runtime leaves a publishing Git worktree with conditional config to its owner", () =>
    withProcessGlobalTestLock(async () => {
        const root = await fsRealpath(await fixture.checkout());
        const common = join(root, ".git");
        const started = join(common, "metadata-checkout-started");
        const release = join(common, "metadata-checkout-release");
        const trace = join(common, "metadata-checkout-trace.jsonl");
        const previousTrace = process.env.GIT_TRACE2_EVENT;
        try {
            const { primary } = await enterProjectRuntime(root);
            const candidate = await git(root, ["rev-parse", "HEAD"]);
            await git(root, ["branch", "delivery-target"]);
            const index = await fsReadFile(join(common, "index"));
            const originalPlan = await fsReadFile(join(root, planPath), "utf8");
            const originalRecord = await fsReadFile(join(root, recordPath), "utf8");
            const worktrees = await git(root, ["worktree", "list", "--porcelain"]);

            await git(root, ["config", "extensions.worktreeConfig", "true"]);
            await git(root, ["config", "--worktree", "user.email", "worktree@example.invalid"]);
            const hookDir = join(common, "metadata-hooks");
            const hook = join(hookDir, "pre-commit");
            const linkedConfig = join(common, "linked-publication.config");
            const sourceHooks = join(root, "source-hooks");
            const sourceConfig = join(common, "source-publication.config");
            await fsMkdir(sourceHooks, { recursive: true });
            await git(root, ["config", `includeIf.gitdir:${common.replaceAll("\\", "/")}.path`, sourceConfig]);
            await git(root, ["config", "--file", sourceConfig, "core.hooksPath", "source-hooks"]);
            const postCheckout = join(sourceHooks, "post-checkout");
            await fsWriteFile(
                postCheckout,
                `#!/bin/sh
[ -z "$GIT_DIR" ] && [ -z "$GIT_WORK_TREE" ] || exit 1
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
printf '%s\n' "$@" > "$common/post-checkout-arguments"
git rev-parse --show-toplevel >> "$common/post-checkout-arguments"
`,
            );
            await fsChmod(postCheckout, 0o755);
            const configuredHooksSupported = await git(root, ["hook", "list", "post-checkout"]).then(
                () => true,
                () => false,
            );
            if (configuredHooksSupported) {
                const configuredHook = join(sourceHooks, "named post-checkout");
                await fsWriteFile(
                    configuredHook,
                    `#!/bin/sh
[ -z "$GIT_DIR" ] && [ -z "$GIT_WORK_TREE" ] || exit 1
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
printf '%s\n' "$@" > "$common/named-hook-arguments"
git rev-parse --show-toplevel >> "$common/named-hook-arguments"
`,
                );
                await fsChmod(configuredHook, 0o755);
                await git(root, ["config", "--file", sourceConfig, "hook.delivery-observer.event", "post-checkout"]);
                await git(root, [
                    "config",
                    "--file",
                    sourceConfig,
                    "hook.delivery-observer.command",
                    `"${configuredHook.replaceAll("\\", "/")}"`,
                ]);
            }
            await fsMkdir(hookDir, { recursive: true });
            await git(root, ["config", "includeIf.gitdir:./worktrees/.path", linkedConfig]);
            await git(root, ["config", "--file", linkedConfig, "core.hooksPath", hookDir]);
            await git(root, ["config", "--file", linkedConfig, "user.name", "Linked Publication Author"]);
            await fsWriteFile(
                hook,
                `#!/bin/sh
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
git rev-parse --show-toplevel > "$common/metadata-checkout-started" || exit 1
attempt=0
while [ "$attempt" -lt 1500 ]; do
    [ -f "$common/metadata-checkout-release" ] && exit 0
    attempt=$((attempt + 1))
    sleep 0.01
done
exit 1
`,
            );
            await fsChmod(hook, 0o755);
            process.env.GIT_TRACE2_EVENT = trace;
            const publication = finalizeLocalPublicationLifecycle(root, "delivery-target", "feature", candidate, [
                planPath,
            ]);
            void publication.catch(() => {});
            let scratch: string | undefined;
            try {
                for (let attempt = 0; attempt < 1000 && !scratch; attempt++) {
                    scratch = await fsReadFile(started, "utf8").then(
                        (text) => text.trim(),
                        (error: Error) => {
                            if (!("code" in error) || error.code !== "ENOENT") throw error;
                            return undefined;
                        },
                    );
                    if (!scratch) await new Promise((resolve) => setTimeout(resolve, 10));
                }
                assert(scratch, "The conditional Git hook did not report its checkout");
                assertStringIncludes(scratch, "runwield-delivery-metadata-");
                const expected = ["0".repeat(candidate.length), candidate, "1", scratch];
                assertEquals(
                    (await fsReadFile(join(common, "post-checkout-arguments"), "utf8")).trim().split("\n"),
                    expected,
                );
                if (configuredHooksSupported)
                    assertEquals(
                        (await fsReadFile(join(common, "named-hook-arguments"), "utf8")).trim().split("\n"),
                        expected,
                    );
                const gitLink = join(scratch, ".git");
                const heldGitLink = join(scratch, "held-git-link");
                // Reproduce the observable removal window while the directory still exists.
                await fsRename(gitLink, heldGitLink);
                try {
                    const registration = await git(root, ["worktree", "list", "--porcelain"]);
                    assertStringIncludes(registration, scratch);
                    assertStringIncludes(registration, "prunable");
                    const inspection = await inspectProjectRuntimeReadAccess(root);
                    assertEquals(inspection.kind, "ready", JSON.stringify(inspection));
                    await enterProjectRuntime(root);
                } finally {
                    await fsRename(heldGitLink, gitLink);
                }
                assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
                await enterProjectRuntime(root);
                assert(!(await fsReadFile(primary.layoutMarkerPath, "utf8")).includes(scratch));
                assertEquals(await fsReadFile(join(common, "index")), index);
                assertEquals(await git(root, ["rev-parse", "HEAD"]), candidate);
            } finally {
                await fsWriteFile(release, "continue");
                await publication;
            }

            const published = await publication;
            assert(scratch);
            await assertRejects(() => fsLstat(scratch));
            const worktreeEdits = (await fsReadFile(trace, "utf8"))
                .split("\n")
                .filter(Boolean)
                .flatMap((line) => {
                    const event: GitTraceEvent = JSON.parse(line);
                    const invocation = event.argv?.slice(1);
                    return event.event === "start" &&
                        invocation?.[0] === "worktree" &&
                        ["add", "remove"].includes(invocation[1])
                        ? [invocation]
                        : [];
                });
            const scratchArgument = worktreeEdits[0]?.[3];
            assert(scratchArgument);
            assertEquals(
                resolve(await fsRealpath(dirname(scratchArgument)), basename(scratchArgument)),
                resolve(scratch),
            );
            assertEquals(worktreeEdits, [
                ["worktree", "add", "--detach", scratchArgument, candidate],
                ["worktree", "remove", "--force", scratchArgument],
            ]);
            assertEquals(
                await git(root, ["show", "-s", "--format=%an <%ae>", published]),
                "Linked Publication Author <worktree@example.invalid>",
            );
            const publishedPlan = parsePlanFrontMatter(await git(root, ["show", `${published}:${planPath}`]));
            const publishedRecord = workRecords.documents.parse(
                await git(root, ["show", `${published}:${recordPath}`]),
            );
            assertEquals(publishedPlan.attrs.status, "verified");
            assertEquals(
                publishedPlan.body,
                parsePlanFrontMatter(await git(root, ["show", `${candidate}:${planPath}`])).body,
            );
            assertEquals(publishedRecord.attrs.status, "approved");
            assertEquals(
                publishedRecord.body,
                workRecords.documents.parse(await git(root, ["show", `${candidate}:${recordPath}`])).body,
            );
            assertEquals(await fsReadFile(join(root, planPath), "utf8"), originalPlan);
            assertEquals(await fsReadFile(join(root, recordPath), "utf8"), originalRecord);
            assertEquals(await git(root, ["rev-parse", "HEAD"]), candidate);
            assertEquals(await git(root, ["worktree", "list", "--porcelain"]), worktrees);
        } finally {
            if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
            else process.env.GIT_TRACE2_EVENT = previousTrace;
            await fsRm(root, { recursive: true });
        }
    }));

test("publication owns its scratch through native Git add and remove", () =>
    withProcessGlobalTestLock(async () => {
        const root = await fsRealpath(await fixture.checkout());
        const observer = await fsMkdtemp(join(tmpdir(), "runwield-publication-boundary-"));
        const originalPath = process.env.PATH || "";
        try {
            await enterProjectRuntime(root);
            const candidate = await git(root, ["rev-parse", "HEAD"]);
            const source = join(observer, "git-fixture.ts");
            await fsWriteFile(
                source,
                `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
const directory = ${JSON.stringify(observer)};
const git = () => spawnSync("git", args, { stdio: "inherit", env: { ...process.env, PATH: ${JSON.stringify(originalPath)} } }).status ?? 1;
async function pause(operation: string, checkout: string) {
    writeFileSync(join(directory, operation), checkout);
    for (let attempt = 0; attempt < 1500; attempt++) {
        if (existsSync(join(directory, operation + "-release"))) return;
        await new Promise((resume) => setTimeout(resume, 10));
    }
    throw new Error("Publication fixture did not release " + operation);
}
if (args[0] === "worktree" && args[1] === "add") {
    const status = git();
    if (!status) await pause("add", args[3]);
    process.exit(status);
}
if (args[0] === "worktree" && args[1] === "remove") await pause("remove", args[3]);
process.exit(git());
`,
            );
            await writeRuntimeExecutableFixture(join(observer, "git"), source);
            process.env.PATH = `${observer}${delimiter}${originalPath}`;
            const publication = finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath]);
            void publication.catch(() => {});
            try {
                for (const operation of ["add", "remove"]) {
                    let checkout = "";
                    for (let attempt = 0; attempt < 1000 && !checkout; attempt++) {
                        checkout = await fsReadFile(join(observer, operation), "utf8").catch((error) => {
                            if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
                            throw error;
                        });
                        if (!checkout) await new Promise((resume) => setTimeout(resume, 10));
                    }
                    assert(checkout, `Git did not reach worktree ${operation}`);
                    const link = join(checkout, ".git");
                    const held = join(observer, "held-git-link");
                    await fsRename(link, held);
                    try {
                        assertStringIncludes(await git(root, ["worktree", "list", "--porcelain"]), "prunable");
                        const inspection = await inspectProjectRuntimeReadAccess(root);
                        assertEquals(inspection.kind, "ready", JSON.stringify(inspection));
                        await enterProjectRuntime(root);
                    } finally {
                        await fsRename(held, link);
                    }
                    await fsWriteFile(join(observer, `${operation}-release`), "continue");
                }
            } finally {
                await fsWriteFile(join(observer, "add-release"), "continue");
                await fsWriteFile(join(observer, "remove-release"), "continue");
                await publication;
            }
        } finally {
            process.env.PATH = originalPath;
            await removeExecutableFixtureDirectory(observer);
            await fsRm(root, { recursive: true });
        }
    }));

test("a live scratch lease only applies to the Git repository that created it", async () => {
    const oldRepository = await fsRealpath(await fixture.checkout());
    const publishingRepository = await fsRealpath(await fixture.checkout());
    const checkout = join(publishingRepository, "reused-scratch");
    try {
        await enterProjectRuntime(oldRepository);
        await enterProjectRuntime(publishingRepository);
        await git(oldRepository, ["worktree", "add", "--detach", checkout]);
        for (const name of await fsReaddir(checkout)) await fsRm(join(checkout, name), { recursive: true });
        const release = await ownPublicationMetadataCheckout(publishingRepository, checkout);
        try {
            await git(publishingRepository, ["worktree", "add", "--detach", checkout]);
            const link = join(checkout, ".git");
            const held = join(publishingRepository, "held-git-link");
            await fsRename(link, held);
            try {
                assertStringIncludes(await git(oldRepository, ["worktree", "list", "--porcelain"]), "prunable");
                assertStringIncludes(await git(publishingRepository, ["worktree", "list", "--porcelain"]), "prunable");
                assertEquals((await inspectProjectRuntimeReadAccess(publishingRepository)).kind, "ready");
                const stale = await inspectProjectRuntimeReadAccess(oldRepository);
                assert(stale.kind === "blocked");
                assertEquals(stale.paths, [checkout]);
                await assertRejects(() => enterProjectRuntime(oldRepository), Error, "whose .git links are missing");
            } finally {
                await fsRename(held, link);
            }
            await git(publishingRepository, ["worktree", "remove", "--force", checkout]);
        } finally {
            await release();
        }
    } finally {
        await fsRm(oldRepository, { recursive: true });
        await fsRm(publishingRepository, { recursive: true });
    }
});

test("a publishing checkout's ownership requires its original directory and a live process", async () => {
    const root = await fsRealpath(await fixture.checkout());
    const checkout = join(root, "runwield-delivery-metadata-disconnected");
    const moved = join(root, "original-checkout");
    const durable = join(checkout, "preserve.txt");
    try {
        await enterProjectRuntime(root);
        await git(root, ["worktree", "add", "--detach", checkout]);
        await fsRm(join(checkout, ".git"));
        await fsWriteFile(durable, "original bytes\n");
        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");

        const child = spawn(
            process.execPath,
            runtimeSourceArgs([
                "eval",
                `
            import { ownPublicationMetadataCheckout } from "@runwield/project-runtime/publication-git";
            await ownPublicationMetadataCheckout(${JSON.stringify(root)}, ${JSON.stringify(checkout)});
            console.log("claimed");
            await new Promise((resolve) => setTimeout(resolve, 30000));
        `,
            ]),
            { stdio: ["ignore", "pipe", "inherit"] },
        );
        const exited = once(child, "exit");
        try {
            await Promise.race([
                once(child.stdout, "data"),
                exited.then(() => {
                    throw new Error("The publication ownership process stopped before claiming its checkout.");
                }),
            ]);
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
            await enterProjectRuntime(root);

            await fsRename(checkout, moved);
            await fsMkdir(checkout);
            await fsWriteFile(durable, "replacement bytes\n");
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");
            assertEquals(await fsReadFile(durable, "utf8"), "replacement bytes\n");
            await fsRm(checkout, { recursive: true });
            await fsRename(moved, checkout);
        } finally {
            child.kill("SIGKILL");
            await exited;
        }
        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");
        await assertRejects(() => enterProjectRuntime(root), Error, "whose .git links are missing");
        assertEquals(await fsReadFile(durable, "utf8"), "original bytes\n");
    } finally {
        await fsRm(root, { recursive: true });
    }
});

for (const publication of [false, true]) {
    test(`native reference veto rolls back setup ${publication ? "during publication" : "in Git"}`, async () => {
        const root = await fsRealpath(await fixture.checkout());
        const common = join(root, ".git");
        const record = join(common, "vetoed-checkout");
        try {
            const candidate = await git(root, ["rev-parse", "HEAD"]);
            const hooks = join(common, "hooks");
            await fsMkdir(hooks, { recursive: true });
            const hook = join(hooks, "reference-transaction");
            await fsWriteFile(
                hook,
                `#!/bin/sh
cat >/dev/null
[ "$1" = prepared ] || exit 0
common=$(git rev-parse --path-format=absolute --git-common-dir) || exit 1
for admin in "$common"/worktrees/*; do
    [ -f "$admin/gitdir" ] || continue
    IFS= read -r link < "$admin/gitdir" || exit 1
    scratch=$(dirname "$link")
    printf '%s\n' "$scratch" > "$common/vetoed-checkout" || exit 1
    printf '%s\n' 'native Git rolls back these files' > "$scratch/keep.txt" || exit 1
    echo "reference hook vetoed metadata checkout" >&2
    exit 19
done
`,
            );
            await fsChmod(hook, 0o755);
            const attempt = publication
                ? () => finalizeLocalPublicationLifecycle(root, "main", "feature", candidate, [planPath])
                : () => git(root, ["worktree", "add", "--detach", join(root, "native-scratch"), candidate]);
            await assertRejects(attempt, Error, publication ? undefined : "reference hook vetoed metadata checkout");
            const scratch = (await fsReadFile(record, "utf8")).trim();
            await assertRejects(() => fsLstat(scratch), Error, "ENOENT");
            assertEquals(await git(root, ["rev-parse", "HEAD"]), candidate);
            if (publication) {
                const leases = (await fsReaddir(tmpdir())).filter((name) => name.startsWith(".runwield-publication-"));
                assertEquals(leases, []);
            }
        } finally {
            await fsRm(root, { recursive: true });
        }
    });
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
