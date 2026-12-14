import { rm, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ensureRunWieldOwnedGitignoreBlock } from "@runwield/project-runtime/owned-paths";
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
                                const response = await fetch(
                                    new URL(`/api/file-content${url.search}&path=${file}`, url),
                                );
                                assertEquals((await response.json()).newContent, contents);
                            }
                            await decide(url, "deny", { conversationTurn: true, feedback: "Change the file" });
                            for (let i = 0; i < 300; i++) {
                                const next = await status(url);
                                if (next.revision > before.revision) {
                                    try {
                                        assertStringIncludes(next.rawPatch, "+Engineer change");
                                        const response = await fetch(
                                            new URL(`/api/file-content${url.search}&path=engineer.txt`, url),
                                        );
                                        assertEquals((await response.json()).newContent, "Engineer change\n");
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
            await ensureRunWieldOwnedGitignoreBlock(cwd);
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
                        const selectedContent = await fetch(
                            new URL(`/api/file-content${url.search}&path=base.txt`, url),
                        );
                        assertEquals((await selectedContent.json()).newContent, "selected head\n");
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
                                    const selectedContent = await fetch(
                                        new URL(`/api/file-content${url.search}&path=moved.txt`, url),
                                    );
                                    assertEquals((await selectedContent.json()).newContent, "remote head change\n");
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
