import { checkoutPlanDocuments } from "@runwield/plans/checkout-plan-documents";
import { seedPlan, seedPlanController } from "../plans/testing/plan-state-fixture.ts";
import { withRetainedPlanFixture } from "../plans/testing/retained-plan-fixture.ts";
import { makeTempDirectory, makeTempFile } from "../../temp-file.ts";
import { projects, type ProjectLaunchContext } from "@runwield/projects";
import { test } from "node:test";
import {
    mkdir as fsMkdir,
    readFile as fsReadFile,
    realpath as fsRealpath,
    rm as fsRm,
    writeFile as fsWriteFile,
} from "node:fs/promises";
import process from "node:process";
import {
    ok as assert,
    notStrictEqual as assertNotStrictEquals,
    strictEqual as assertStrictEquals,
} from "node:assert/strict";
import { assertEquals, assertRejects } from "../../assertions.ts";
import { join } from "node:path";
import { getRunWieldRuntimeDir } from "@runwield/project-runtime/legacy-paths";

import { withProcessGlobalTestLock } from "../../process-global-lock.ts";
import { defineCommittedGitFixture, git } from "../../git-test-fixture.ts";
import {
    enterProjectRuntime,
    checkedProjectRuntimeLayout,
    inspectProjectRuntimeReadAccess,
    ProjectRuntimeEntryRefusedError,
    resolveProjectRuntimeLayout,
    withProjectRuntimeReadScope,
} from "@runwield/project-runtime/layout";

import { listEntries } from "@runwield/project-runtime/test-fixtures";

const fixture = defineCommittedGitFixture({ "README.md": "# Runtime read scope\n" });

test("fresh inspection phases discard inherited checks and invalidate the caller on return", async () => {
    const root = await fixture.checkout();
    try {
        const layout = await enterProjectRuntime(root);
        const marker = await fsReadFile(layout.primary.layoutMarkerPath, "utf8");
        await withProjectRuntimeReadScope(async () => {
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
            await fsWriteFile(layout.primary.layoutMarkerPath, JSON.stringify({ version: 999 }));
            await withProjectRuntimeReadScope(
                async () => {
                    assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");
                },
                { fresh: true },
            );
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");

            await fsWriteFile(layout.primary.layoutMarkerPath, marker);
            const started = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const phase = withProjectRuntimeReadScope(
                async () => {
                    assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
                    started.resolve();
                    await resume.promise;
                },
                { fresh: true },
            );
            await started.promise;
            try {
                // This read belongs to the parent while its independent phase is suspended.
                assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
                await fsWriteFile(layout.primary.layoutMarkerPath, JSON.stringify({ version: 999 }));
            } finally {
                resume.resolve();
                await phase;
            }
            assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");
        });
    } finally {
        await fsRm(root, { recursive: true });
    }
});

for (const fails of [false, true]) {
    test(`fresh inspection expires for detached passive readers after ${fails ? "failure" : "success"}`, async () => {
        const root = await fixture.checkout();
        const resume = Promise.withResolvers<void>();
        try {
            const layout = await enterProjectRuntime(root);
            await withProjectRuntimeReadScope(async () => {
                let continuation = Promise.resolve("not started");
                const phase = withProjectRuntimeReadScope(
                    async () => {
                        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
                        continuation = (async () => {
                            await resume.promise;
                            return (await inspectProjectRuntimeReadAccess(root)).kind;
                        })();
                        if (fails) throw new Error("inspection failed");
                    },
                    { fresh: true },
                );
                if (fails) await assertRejects(() => phase, Error, "inspection failed");
                else await phase;
                await fsWriteFile(layout.primary.layoutMarkerPath, JSON.stringify({ version: 999 }));
                resume.resolve();
                assertEquals(await continuation, "blocked");
            });
        } finally {
            resume.resolve();
            await fsRm(root, { recursive: true });
        }
    });
}

test("runtime read scope shares passive checks but never shares writer admission", async () => {
    const root = await fixture.checkout({ prefix: "runwield-runtime-read-scope-" });
    try {
        const layout = await enterProjectRuntime(root);
        await withProjectRuntimeReadScope(async () => {
            const first = inspectProjectRuntimeReadAccess(root);
            assertStrictEquals(inspectProjectRuntimeReadAccess(root), first);
            await first;
            await fsWriteFile(layout.primary.layoutMarkerPath, "{invalid");
            await assertRejects(() => enterProjectRuntime(root), ProjectRuntimeEntryRefusedError);
        });
        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "blocked");
    } finally {
        await fsRm(root, { recursive: true });
    }
});

test("runtime read scope verifies different checkouts independently", async () => {
    const first = await fixture.checkout({ prefix: "runwield-runtime-read-first-" });
    const second = await fixture.checkout({ prefix: "runwield-runtime-read-second-" });
    try {
        await withProjectRuntimeReadScope(async () => {
            const layouts = await Promise.all([enterProjectRuntime(first), enterProjectRuntime(second)]);
            assertNotStrictEquals(layouts[0], layouts[1]);
            assertEquals(layouts[0].primary.checkoutRoot, await fsRealpath(first));
            assertEquals(layouts[1].primary.checkoutRoot, await fsRealpath(second));
        });
    } finally {
        await fsRm(first, { recursive: true });
        await fsRm(second, { recursive: true });
    }
});

test("runtime read scope verifies the same checkout separately for each account and personal owner", async () => {
    const root = await fixture.checkout();
    const firstHome = await makeTempDirectory();
    const secondHome = await makeTempDirectory();
    const first: ProjectLaunchContext = {
        executionAccountHome: await fsRealpath(firstHome),
        personalOwner: { kind: "managed-remote", identity: "first-owner" },
    };
    const contexts: ProjectLaunchContext[] = [
        first,
        { ...first, executionAccountHome: await fsRealpath(secondHome) },
        { ...first, personalOwner: { kind: "managed-remote", identity: "second-owner" } },
    ];
    try {
        await enterProjectRuntime(root);
        await withProjectRuntimeReadScope(async () => {
            const paths = await Promise.all(
                contexts.map((context) =>
                    projects.launch.withContext(context, async () => {
                        const firstRead = inspectProjectRuntimeReadAccess(root);
                        assertStrictEquals(inspectProjectRuntimeReadAccess(root), firstRead);
                        const inspection = await firstRead;
                        if (inspection.kind === "blocked") throw new ProjectRuntimeEntryRefusedError(inspection);
                        assertEquals(
                            inspection.layout.primary.worktreeRegistryPath,
                            resolveProjectRuntimeLayout(root, { context }).primary.worktreeRegistryPath,
                        );
                        return inspection.layout.primary.worktreeRegistryPath;
                    }),
                ),
            );
            assertEquals(new Set(paths).size, contexts.length);
        });
    } finally {
        await Promise.all([root, firstHome, secondHome].map((path) => fsRm(path, { recursive: true })));
    }
});

interface GitTraceEvent {
    event: string;
    argv?: string[];
}

interface TracedProject {
    root: string;
    listings: () => Promise<number>;
    indexQueries: () => Promise<number>;
    identityQueries: () => Promise<number>;
}

async function withTracedProject(run: (project: TracedProject) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const root = await fixture.checkout();
        const trace = await makeTempFile({ prefix: "runwield-runtime-git-trace-" });
        const previous = process.env["GIT_TRACE2_EVENT"];
        try {
            await enterProjectRuntime(root);
            await withRetainedPlanFixture(root, async () => {
                process.env["GIT_TRACE2_EVENT"] = trace;
                await run({
                    root,
                    identityQueries: async () => {
                        const events: GitTraceEvent[] = (await fsReadFile(trace, "utf8"))
                            .trim()
                            .split("\n")
                            .filter(Boolean)
                            .map((line) => JSON.parse(line));
                        return events.filter(
                            (event) =>
                                event.event === "start" &&
                                event.argv?.slice(-4).join(" ") ===
                                    "rev-parse --show-toplevel --git-common-dir --git-dir",
                        ).length;
                    },
                    indexQueries: async () => {
                        const events: GitTraceEvent[] = (await fsReadFile(trace, "utf8"))
                            .trim()
                            .split("\n")
                            .filter(Boolean)
                            .map((line) => JSON.parse(line));
                        return events.filter(
                            (event) =>
                                event.event === "start" && event.argv?.slice(-4).join(" ") === "ls-files -z -- .wld",
                        ).length;
                    },
                    listings: async () => {
                        const lines = (await fsReadFile(trace, "utf8")).trim().split("\n").filter(Boolean);
                        const events: GitTraceEvent[] = lines.map((line) => JSON.parse(line));
                        return events.filter(
                            (event) =>
                                event.event === "start" &&
                                event.argv
                                    ?.filter((arg) => arg !== "-z")
                                    .slice(-3)
                                    .join(" ") === "worktree list --porcelain",
                        ).length;
                    },
                });
            });
        } finally {
            if (previous === undefined) delete process.env["GIT_TRACE2_EVENT"];
            else process.env["GIT_TRACE2_EVENT"] = previous;
            await fsRm(trace);
            await fsRm(root, { recursive: true });
        }
    });
}

/** Let repository metadata age past the window in which Git answers are never reused. */
async function settleGitEvidence(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 150));
}

async function recreateLegacyDebug(root: string, name: string) {
    const directory = join(getRunWieldRuntimeDir(await fsRealpath(root)), "debug");
    await fsMkdir(directory, { recursive: true });
    await fsWriteFile(join(directory, name), name);
}

test("bounded runtime reads share real Git inspection and ask Git again only for changed evidence", async () => {
    await withTracedProject(async ({ root, listings }) => {
        await withProjectRuntimeReadScope(async () => {
            await Promise.all([checkedProjectRuntimeLayout(root), checkedProjectRuntimeLayout(root)]);
            await withProjectRuntimeReadScope(() => checkedProjectRuntimeLayout(root));
        });
        assert((await listings()) <= 1);
        await settleGitEvidence();
        await checkedProjectRuntimeLayout(root);
        const settled = await listings();
        await checkedProjectRuntimeLayout(root);
        assertEquals(await listings(), settled);
        await git(root, ["branch", "-m", "renamed-main"]);
        await checkedProjectRuntimeLayout(root);
        assertEquals(await listings(), settled + 1);
    });
});

test("Plan lists share validation without caching Plan or controller contents", async () => {
    await withTracedProject(async ({ root, listings }) => {
        for (const name of ["first", "second", "third"]) {
            await seedPlan(root, name, `# ${name}\n`, { planId: name, status: "draft" });
        }
        const before = await listings();
        assertEquals((await checkoutPlanDocuments.open(root).list()).length, 3);
        assert((await listings()) - before <= 1);
        const first = await checkoutPlanDocuments.open(root).load("first");
        await seedPlanController(
            root,
            { planName: "first", planId: first?.attrs.planId },
            {
                validationCiAttempts: 2,
            },
        );
        assertEquals((await checkoutPlanDocuments.open(root).load("first"))?.attrs.validationCiAttempts, 2);
        const runtimeFile = join(root, ".wld", "debug", "tracked.txt");
        await fsMkdir(join(root, ".wld", "debug"), { recursive: true });
        await fsWriteFile(runtimeFile, "must be detected after the previous read\n");
        await git(root, ["add", "-f", ".wld/debug/tracked.txt"]);
        await assertRejects(() => checkoutPlanDocuments.open(root).list(), ProjectRuntimeEntryRefusedError);
    });
});

test("registry lists share inspection within a read and reject newly staged runtime on the next read", async () => {
    await withTracedProject(async ({ root, listings, indexQueries }) => {
        await settleGitEvidence();
        assertEquals(await listEntries(root), []);
        assert((await listings()) <= 1);
        const firstIndexQueries = await indexQueries();
        assertEquals(await listEntries(root), []);
        assertEquals(await indexQueries(), firstIndexQueries);
        assert((await listings()) <= 2);
        const runtimeFile = join(root, ".wld", "debug", "tracked.txt");
        await fsMkdir(join(root, ".wld", "debug"), { recursive: true });
        await fsWriteFile(runtimeFile, "newly staged runtime must be detected\n");
        await git(root, ["add", "-f", ".wld/debug/tracked.txt"]);
        await assertRejects(() => listEntries(root), ProjectRuntimeEntryRefusedError);
        assert((await indexQueries()) > firstIndexQueries);
        await git(root, ["reset", "--", ".wld/debug/tracked.txt"]);
        assertEquals(await listEntries(root), []);
    });
});

test("controller writes revalidate and invalidate surrounding runtime reads", async () => {
    await withTracedProject(async ({ root }) => {
        await withProjectRuntimeReadScope(async () => {
            const layout = await enterProjectRuntime(root);
            await recreateLegacyDebug(root, "before-write.txt");
            await seedPlanController(root, { planId: "test", planName: "test" }, { validationCiAttempts: 1 });
            assertEquals(
                await fsReadFile(join(layout.primary.debugRoot, "before-write.txt"), "utf8"),
                "before-write.txt",
            );
            await recreateLegacyDebug(root, "after-write.txt");
            await enterProjectRuntime(root);
            assertEquals(
                await fsReadFile(join(layout.primary.debugRoot, "after-write.txt"), "utf8"),
                "after-write.txt",
            );
        });
    });
});

test("detached async reads cannot retain a completed runtime validation scope", async () => {
    await withTracedProject(async ({ root }) => {
        const resume = Promise.withResolvers<void>();
        const continuation = { result: Promise.resolve() };
        await withProjectRuntimeReadScope(async () => {
            await enterProjectRuntime(root);
            continuation.result = (async () => {
                await resume.promise;
                const layout = await withProjectRuntimeReadScope(() => enterProjectRuntime(root));
                assertEquals(await fsReadFile(join(layout.primary.debugRoot, "later.txt"), "utf8"), "later.txt");
            })();
        });
        await recreateLegacyDebug(root, "later.txt");
        resume.resolve();
        await continuation.result;
    });
});

test("failed runtime read scopes expire before an inherited continuation resumes", async () => {
    await withTracedProject(async ({ root }) => {
        const resume = Promise.withResolvers<void>();
        const continuation = { result: Promise.resolve() };
        await assertRejects(
            () =>
                withProjectRuntimeReadScope(async () => {
                    await enterProjectRuntime(root);
                    continuation.result = (async () => {
                        await resume.promise;
                        const layout = await enterProjectRuntime(root);
                        assertEquals(
                            await fsReadFile(join(layout.primary.debugRoot, "retry.txt"), "utf8"),
                            "retry.txt",
                        );
                    })();
                    throw new Error("read failed");
                }),
            Error,
            "read failed",
        );
        await recreateLegacyDebug(root, "retry.txt");
        resume.resolve();
        await continuation.result;
    });
});

test("runtime read scope retries failed validation after the evidence is repaired", async () => {
    await withTracedProject(async ({ root }) => {
        const layout = await enterProjectRuntime(root);
        const marker = await fsReadFile(layout.primary.layoutMarkerPath, "utf8");
        await withProjectRuntimeReadScope(async () => {
            await fsWriteFile(layout.primary.layoutMarkerPath, "{invalid");
            await assertRejects(() => enterProjectRuntime(root), ProjectRuntimeEntryRefusedError);
            await fsWriteFile(layout.primary.layoutMarkerPath, marker);
            assertEquals((await enterProjectRuntime(root)).primary.checkoutRoot, layout.primary.checkoutRoot);
        });
    });
});

test("one passive runtime inspection resolves its selected checkout identity once", async () => {
    await withTracedProject(async ({ root, identityQueries }) => {
        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
        assertEquals(await identityQueries(), 0);
        const included = join(root, "extra.gitconfig");
        await fsWriteFile(included, "[user]\nname = Included\n");
        await git(root, ["config", "include.path", included]);
        assertEquals((await inspectProjectRuntimeReadAccess(root)).kind, "ready");
        assertEquals(await identityQueries(), 1);
    });
});
