import { join } from "node:path";
import { mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { makeTempDirectory } from "../../../../test-support/temp-file.ts";
import { withRuntimeCommandFixture } from "../testing/runtime-command-fixture.ts";
import { defineGitFixture, git } from "../../../../test-support/git-test-fixture.ts";
import { resolveReviewTarget, resolveReviewTargetWithForge } from "@runwield/browser-review/standalone/review-target";
import { runStandaloneReview } from "@runwield/browser-review/standalone/review-loop";
const fixture = defineGitFixture(async (cwd) => {
    await writeFile(`${cwd}/base.txt`, "base\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "base"]);
    await git(cwd, ["switch", "-c", "topic"]);
    await writeFile(`${cwd}/base.txt`, "selected head\n");
    await writeFile(`${cwd}/topic-only.txt`, "topic only\n");
    await git(cwd, ["add", "."]);
    await git(cwd, ["commit", "-m", "topic content"]);
    await git(cwd, ["switch", "main"]);
    await git(cwd, ["branch", "--set-upstream-to=main", "topic"]);
});
interface ConversationStatus {
    revision: number;
    reviewRevision: number;
    rawPatch: string;
    events: Array<{ delta: string; agentName: string }>;
}
async function status(url: URL): Promise<ConversationStatus> {
    const response = await fetch(new URL(`/api/review/conversation${url.search}`, url));
    return await response.json();
}
async function pagePayload(url: URL) {
    const page = await fetch(url);
    const html = await page.text();
    assertEquals(page.status, 200);
    const payload = html.match(/<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/)?.[1];
    if (!payload) throw new Error("Code Review page omitted its payload.");
    return JSON.parse(payload) as {
        standalonePageId?: string;
        reviewStatus?: { stagedFiles: string[]; unstagedFiles: string[]; untrackedFiles: string[] };
    };
}
async function assertReviewFileContent(url: URL, reviewRevision: number, path: string, content: string) {
    const request = new URL(`/api/file-content${url.search}`, url);
    request.searchParams.set("path", path);
    request.searchParams.set("revision", String(reviewRevision));
    const response = await fetch(request);
    assertEquals(response.status, 200, response.ok ? undefined : await response.text());
    assertEquals((await response.json()).newContent, content);
}
async function decide(url: URL, endpoint: string, body: Record<string, string | boolean | number>) {
    const { reviewRevision } = await status(url);
    const response = await fetch(new URL(`/api/review/${endpoint}${url.search}`, url), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reviewRevision, ...body }),
    });
    assertEquals(response.status, 200, await response.text());
}
test("Engineer uses one real saved Session and refreshes its edited worktree diff", async () => {
    await withRuntimeCommandFixture("standalone-loop-", async ({ setModelResponseFactories }) => {
        const cwd = await fixture.checkout();
        let path = "";
        let browserRun = Promise.resolve();
        const output: string[] = [];
        try {
            const target = await resolveReviewTarget(cwd, "topic");
            setModelResponseFactories([
                () => {
                    path = target.worktree!.path;
                    return fauxAssistantMessage(
                        fauxToolCall("write", {
                            path: "engineer.txt",
                            content: "Engineer change\n",
                        }),
                    );
                },
                () => fauxAssistantMessage("I changed the file."),
                () =>
                    fauxAssistantMessage(
                        fauxToolCall("write", {
                            path: "engineer.txt",
                            content: "Engineer change\nFollow-up edit\n",
                        }),
                    ),
                () => fauxAssistantMessage("I kept the earlier edit and applied the follow-up."),
            ]);
            await runStandaloneReview(target, {
                print: (text) => output.push(text),
                browser: {
                    open: (link) => {
                        browserRun = (async () => {
                            const url = new URL(link);
                            const before = await status(url);
                            for (const [file, contents] of [
                                ["base.txt", "selected head\n"],
                                ["topic-only.txt", "topic only\n"],
                            ]) {
                                await assertReviewFileContent(url, before.reviewRevision, file, contents);
                            }
                            await decide(url, "deny", { conversationTurn: true, feedback: "Change the file" });
                            for (let i = 0; i < 300; i++) {
                                const next = await status(url);
                                if (next.revision > before.revision) {
                                    try {
                                        assertStringIncludes(next.rawPatch, "+Engineer change");
                                        const reloaded = await pagePayload(url);
                                        assertEquals(reloaded.reviewStatus?.untrackedFiles, ["engineer.txt"]);
                                        await assertReviewFileContent(
                                            url,
                                            next.reviewRevision,
                                            "engineer.txt",
                                            "Engineer change\n",
                                        );
                                        assertStringIncludes(
                                            next.events.map((event) => event.delta).join(""),
                                            "I changed the file.",
                                        );
                                        assertEquals(next.events[0].agentName, "Engineer");
                                        await decide(url, "deny", {
                                            conversationTurn: true,
                                            feedback: "Make a follow-up edit",
                                            reviewRevision: next.reviewRevision,
                                        });
                                        let refreshed = false;
                                        for (let j = 0; j < 300; j++) {
                                            const followup = await status(url);
                                            if (followup.revision > next.revision) {
                                                assertStringIncludes(followup.rawPatch, "+Follow-up edit");
                                                assertStringIncludes(
                                                    followup.events.map((event) => event.delta).join(""),
                                                    "applied the follow-up",
                                                );
                                                refreshed = true;
                                                break;
                                            }
                                            await new Promise((resolve) => setTimeout(resolve, 30));
                                        }
                                        assertEquals(refreshed, true);
                                    } finally {
                                        await decide(url, "exit", {});
                                    }
                                    return;
                                }
                                await new Promise((resolve) => setTimeout(resolve, 30));
                            }
                            await decide(url, "exit", {});
                            throw new Error("Engineer did not refresh the diff.");
                        })();
                        // Attach rejection immediately; the assertion is awaited below.
                        browserRun.catch(async () => {
                            await decide(new URL(link), "exit", {}).catch(() => {});
                        });
                        return Promise.resolve(true);
                    },
                },
            });
            await browserRun;
            assertEquals(await git(cwd, ["status", "--porcelain", "--", "engineer.txt"]), "");
            assertEquals(output.filter((line) => line.startsWith("Engineer Session:")).length, 1);
            assertStringIncludes(output.join("\n"), "wld resume");
            assertStringIncludes(output.join("\n"), "kept:");
        } finally {
            if (path) await rm(path, { recursive: true }).catch(() => {});
            await rm(cwd, { recursive: true });
        }
    });
});
test("cancel review makes no commit, creates no worktree, and starts no Engineer", async () => {
    const cwd = await fixture.checkout();
    let browserRun = Promise.resolve();
    const output: string[] = [];
    try {
        const head = await git(cwd, ["rev-parse", "HEAD"]);
        const worktrees = await git(cwd, ["worktree", "list", "--porcelain"]);
        await runStandaloneReview(await resolveReviewTarget(cwd, "topic"), {
            print: (text) => output.push(text),
            browser: {
                open: (link) => {
                    browserRun = decide(new URL(link), "exit", {});
                    return Promise.resolve(true);
                },
            },
        });
        await browserRun;
        assertEquals(await git(cwd, ["rev-parse", "HEAD"]), head);
        assertEquals(await git(cwd, ["worktree", "list", "--porcelain"]), worktrees);
        assertEquals(
            output.some((line) => line.startsWith("Engineer Session:")),
            false,
        );
        assertStringIncludes(output.join("\n"), "No review worktree");
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("standalone uncommitted review accepts approval only from the tab displaying the latest worktree patch", async () => {
    await withRuntimeCommandFixture("standalone-reload-", async ({ setModelResponseFactory }) => {
        const cwd = await fixture.checkout();
        const remote = await makeTempDirectory();
        let browserRun = Promise.resolve();
        const output: string[] = [];
        try {
            await writeFile(join(cwd, ".gitignore"), ".wld/\n");
            await git(cwd, ["add", ".gitignore"]);
            await git(cwd, ["commit", "-m", "initialize runtime ignore rules"]);
            await git(remote, ["init", "--bare"]);
            await git(cwd, ["remote", "add", "origin", remote]);
            await git(cwd, ["push", "-u", "origin", "HEAD"]);
            const head = await git(cwd, ["rev-parse", "HEAD"]);
            await writeFile(`${cwd}/base.txt`, "first worktree change\n");
            await git(cwd, ["add", "base.txt"]);
            const staged = await git(cwd, ["diff", "--cached"]);
            setModelResponseFactory(async () => {
                await git(cwd, ["add", "base.txt"]);
                await git(cwd, ["commit", "-m", "reviewed"]);
                await git(cwd, ["push"]);
                return fauxAssistantMessage("Pushed the reviewed change.");
            });
            await runStandaloneReview(await resolveReviewTarget(cwd), {
                print: (text) => output.push(text),
                browser: {
                    open(link) {
                        const url = new URL(link);
                        const approve = (reviewRevision: number) =>
                            fetch(new URL(`/api/review/feedback${url.search}`, url), {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({ reviewRevision, reviewAction: "approve_commit" }),
                            });
                        const displayedRevision = async (visibleChange: string) => {
                            const page = await fetch(url);
                            assertEquals(page.status, 200);
                            const html = await page.text();
                            const payload = html.match(
                                /<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/,
                            )?.[1];
                            if (!payload) throw new Error("Code Review page omitted its payload.");
                            const { rawPatch, reviewRevision } = JSON.parse(payload) as Pick<
                                ConversationStatus,
                                "rawPatch" | "reviewRevision"
                            >;
                            assertStringIncludes(rawPatch, `+${visibleChange}`);
                            return reviewRevision;
                        };
                        browserRun = (async () => {
                            const earlierRevision = await displayedRevision("first worktree change");
                            await writeFile(`${cwd}/base.txt`, "latest worktree change\n");
                            const latestRevision = await displayedRevision("latest worktree change");
                            assertEquals((await approve(earlierRevision)).status, 409);
                            assertEquals(await git(cwd, ["rev-parse", "HEAD"]), head);
                            assertEquals(await git(cwd, ["diff", "--cached"]), staged);
                            const accepted = await approve(latestRevision);
                            assertEquals(accepted.status, 200, await accepted.text());
                            const conversationUrl = new URL(`/api/review/conversation${url.search}`, url);
                            for (let attempt = 0; attempt < 250; attempt++) {
                                const progress = await (await fetch(conversationUrl)).json();
                                if (progress.completed) return;
                                await new Promise((resolve) => setTimeout(resolve, 20));
                            }
                            throw new Error(
                                `Approval did not complete. ${output.join("\n")}\n${await git(cwd, ["status", "--porcelain"])}`,
                            );
                        })();
                        void browserRun.catch(async () => await decide(url, "exit", {}).catch(() => {}));
                        return Promise.resolve(true);
                    },
                },
            });
            await browserRun;
            assertStringIncludes(output.join("\n"), "Changes committed and pushed.");
            assertEquals(await git(cwd, ["show", "@{u}:base.txt"]), "latest worktree change");
        } finally {
            await rm(cwd, { recursive: true });
            await rm(remote, { recursive: true });
        }
    });
});

import { makeForgeFixture } from "../../../../test-support/browser-review/forge-fixture.ts";
test("Post comments submits once, shows completion, and ends without Engineer workspace", async () => {
    const cwd = await fixture.checkout();
    let browserRun = Promise.resolve();
    try {
        const forge = await makeForgeFixture(cwd);
        const target = await resolveReviewTargetWithForge(
            cwd,
            "https://github.com/org/repo/pull/1",
            forge.runtime,
            () => forge.runtime,
        );
        await runStandaloneReview(target, {
            print: () => {},
            browser: {
                open: (link) => {
                    browserRun = (async () => {
                        const url = new URL(link);
                        await decide(url, "feedback", { reviewAction: "post_comments", feedback: "Review notes" });
                        for (let i = 0; i < 150; i++) {
                            const response = await fetch(new URL(`/api/review/conversation${url.search}`, url));
                            const next = await response.json();
                            if (next.completed) {
                                assertStringIncludes(next.resultMessage, "Comments posted");
                                return;
                            }
                            await new Promise((resolve) => setTimeout(resolve, 20));
                        }
                        throw new Error("No completed result.");
                    })();
                    browserRun.catch(async () => {
                        await decide(new URL(link), "exit", {}).catch(() => {});
                    });
                    return Promise.resolve(true);
                },
            },
        });
        await browserRun;
        assertEquals(forge.submissions.length, 1);
        assertEquals(target.worktree, undefined);
    } finally {
        await rm(cwd, { recursive: true });
    }
});
test("ending a standalone PR review removes the private picture directory", async () => {
    const cwd = await fixture.checkout();
    const directories = async () =>
        (await readdir(tmpdir())).filter((entry) => entry.startsWith("runwield-review-images-"));
    const before = await directories();
    let browserRun = Promise.resolve();
    try {
        const forge = await makeForgeFixture(cwd);
        const target = await resolveReviewTargetWithForge(
            cwd,
            "https://github.com/org/repo/pull/1",
            forge.runtime,
            () => forge.runtime,
        );
        await runStandaloneReview(target, {
            print: () => {},
            browser: {
                open(link) {
                    const url = new URL(link);
                    browserRun = (async () => {
                        try {
                            const body = new FormData();
                            body.set("file", new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "note.png"));
                            const response = await fetch(new URL(`/api/upload${url.search}`, url), {
                                method: "POST",
                                body,
                            });
                            assertEquals(response.status, 200);
                            const created = (await directories()).filter((directory) => !before.includes(directory));
                            assertEquals(created.length, 1);
                            const { path } = (await response.json()) as { path: string };
                            assertEquals(await Bun.file(join(tmpdir(), created[0], path)).exists(), true);
                        } finally {
                            await decide(url, "exit", {});
                        }
                    })();
                    void browserRun.catch(() => {});
                    return Promise.resolve(true);
                },
            },
        });
        await browserRun;
        assertEquals(await directories(), before);
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test(
    "a standalone page can reload, then closing the replacement page ends the CLI review",
    { timeout: 8000 },
    async () => {
        const cwd = await fixture.checkout();
        let browserRun = Promise.resolve();
        try {
            const target = await resolveReviewTarget(cwd, "topic");
            let completed = false;
            await runStandaloneReview(target, {
                print: () => {},
                browser: {
                    open(link) {
                        const url = new URL(link);
                        const close = async (pageId: string) => {
                            const endpoint = new URL(`/api/review/exit${url.search}`, url);
                            endpoint.searchParams.set("page", pageId);
                            assertEquals((await fetch(endpoint, { method: "POST" })).status, 200);
                        };
                        browserRun = (async () => {
                            const first = (await pagePayload(url)).standalonePageId;
                            if (!first) throw new Error("Standalone review did not identify its page.");
                            await close(first);
                            const reloaded = (await pagePayload(url)).standalonePageId;
                            if (!reloaded || reloaded === first)
                                throw new Error("Reload did not identify the replacement page.");
                            await close(first); // A late exit beacon must not end the replacement page.
                            await new Promise((resolve) => setTimeout(resolve, 2300));
                            assertEquals(completed, false);
                            await close(reloaded);
                        })();
                        void browserRun.catch(() => decide(url, "exit", {}).catch(() => {}));
                        return Promise.resolve(true);
                    },
                },
            });
            completed = true;
            await browserRun;
        } finally {
            await rm(cwd, { recursive: true });
        }
    },
);

test("closing a failed standalone reload ends the CLI review", { timeout: 8000 }, async () => {
    const cwd = await fixture.checkout();
    let browserRun = Promise.resolve();
    let completed = false;
    try {
        await writeFile(join(cwd, "base.txt"), "uncommitted edit\n");
        const target = await resolveReviewTarget(cwd, undefined);
        await runStandaloneReview(target, {
            print: () => {},
            browser: {
                open(link) {
                    const url = new URL(link);
                    browserRun = (async () => {
                        const first = (await pagePayload(url)).standalonePageId;
                        if (!first) throw new Error("Standalone review did not identify its page.");
                        const exit = new URL(`/api/review/exit${url.search}`, url);
                        exit.searchParams.set("page", first);
                        assertEquals((await fetch(exit, { method: "POST" })).status, 200);

                        const index = join(cwd, ".git", "index");
                        await rename(index, `${index}.saved`);
                        await mkdir(index);
                        let failedPage: string;
                        try {
                            const response = await fetch(url);
                            assertEquals(response.status, 500);
                            failedPage = await response.text();
                        } finally {
                            await rmdir(index);
                            await rename(`${index}.saved`, index);
                        }
                        assertStringIncludes(failedPage, "The current diff is unavailable");
                        await new Promise((resolve) => setTimeout(resolve, 2300));
                        assertEquals(completed, false);

                        const script = failedPage.match(/<script>([\s\S]*?)<\/script>/)?.[1];
                        if (!script) throw new Error("Failed reload did not provide an exit handler.");
                        const listeners = new Map<string, () => void>();
                        const beacons: Promise<Response>[] = [];
                        runInNewContext(script, {
                            addEventListener: listeners.set.bind(listeners),
                            navigator: {
                                sendBeacon: (path: string) =>
                                    beacons.push(fetch(new URL(path, url), { method: "POST" })),
                            },
                        });
                        listeners.get("pagehide")?.();
                        assertEquals(beacons.length, 1);
                        assertEquals((await beacons[0]).status, 200);
                    })();
                    void browserRun.catch(() => decide(url, "exit", {}).catch(() => {}));
                    return Promise.resolve(true);
                },
            },
        });
        completed = true;
        await browserRun;
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("a changed PR head refuses submission, refreshes the diff, and stays open for cancellation", async () => {
    const cwd = await fixture.checkout();
    let browserRun = Promise.resolve();
    const output: string[] = [];
    try {
        const forge = await makeForgeFixture(cwd);
        const target = await resolveReviewTargetWithForge(
            cwd,
            "https://github.com/org/repo/pull/1",
            forge.runtime,
            () => forge.runtime,
        );
        await runStandaloneReview(target, {
            print: (text) => output.push(text),
            browser: {
                open: (link) => {
                    browserRun = (async () => {
                        const url = new URL(link);
                        const before = await status(url);
                        await assertReviewFileContent(url, before.reviewRevision, "base.txt", "selected head\n");
                        await git(cwd, ["switch", "topic"]);
                        await writeFile(`${cwd}/moved.txt`, "remote head change\n");
                        await git(cwd, ["add", "."]);
                        await git(cwd, ["commit", "-m", "remote move"]);
                        const moved = await git(cwd, ["rev-parse", "HEAD"]);
                        await git(cwd, ["update-ref", "refs/pull/1/head", moved]);
                        await git(cwd, ["switch", "main"]);
                        forge.moveHead(moved);
                        await decide(url, "feedback", { reviewAction: "post_comments", feedback: "review notes" });
                        for (let i = 0; i < 200; i++) {
                            const next = await status(url);
                            if (next.revision > before.revision) {
                                try {
                                    assertStringIncludes(next.rawPatch, "+remote head change");
                                    await assertReviewFileContent(
                                        url,
                                        next.reviewRevision,
                                        "moved.txt",
                                        "remote head change\n",
                                    );
                                } finally {
                                    await decide(url, "exit", {});
                                }
                                return;
                            }
                            await new Promise((resolve) => setTimeout(resolve, 20));
                        }
                        await decide(url, "exit", {});
                        throw new Error("Review did not refresh after refusal.");
                    })();
                    browserRun.catch(async () => {
                        await decide(new URL(link), "exit", {}).catch(() => {});
                    });
                    return Promise.resolve(true);
                },
            },
        });
        await browserRun;
        assertEquals(forge.submissions.length, 0);
        assertStringIncludes(output.join("\n"), "head changed");
    } finally {
        await rm(cwd, { recursive: true });
    }
});

test("large standalone reviews keep Guided Review manual", async () => {
    const cwd = await fixture.checkout();
    let browserRun = Promise.resolve();
    try {
        await git(cwd, ["switch", "topic"]);
        for (let index = 0; index < 8; index++) {
            await writeFile(`${cwd}/feature-${index}.ts`, "export const value = 1;\n".repeat(110));
        }
        await git(cwd, ["add", "."]);
        await git(cwd, ["commit", "-m", "large change"]);
        await git(cwd, ["switch", "main"]);
        await runStandaloneReview(await resolveReviewTarget(cwd, "topic"), {
            print: () => {},
            browser: {
                open: (link) => {
                    browserRun = (async () => {
                        const url = new URL(link);
                        try {
                            const html = await (await fetch(url)).text();
                            const embedded = html.match(
                                /<script[^>]*data-code-review-payload[^>]*>([\s\S]*?)<\/script>/,
                            );
                            if (!embedded) throw new Error("Review payload was not embedded");
                            const { guidedReview } = JSON.parse(embedded[1]);
                            assertEquals(guidedReview.autoStart, false);
                            assertEquals(guidedReview.manualAvailable, true);
                            assertEquals(guidedReview.score >= 4, true);
                        } finally {
                            await decide(url, "exit", {});
                        }
                    })();
                    browserRun.catch(() => {});
                    return Promise.resolve(true);
                },
            },
        });
        await browserRun;
    } finally {
        await rm(cwd, { recursive: true });
    }
});
