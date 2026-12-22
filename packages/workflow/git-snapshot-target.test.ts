import { test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { captureReviewCandidate, getWorktreeReviewDiff } from "@runwield/projects";

test("review excludes target changes incorporated after execution began and includes current uncommitted work", async () => {
    const root = await mkdtemp(join(tmpdir(), "review-target-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-qm", "start");
    git("branch", "execution");
    git("branch", "stale");
    await writeFile(join(root, "target.txt"), "Target only\n");
    git("add", "target.txt");
    git("commit", "-qm", "Change on target");
    const target = git("rev-parse", "HEAD");
    git("switch", "-q", "execution");
    await writeFile(join(root, "feature.txt"), "Before merge\n");
    git("add", "feature.txt");
    git("commit", "-qm", "Implementation");
    git("merge", "-q", "main", "--no-edit");
    await writeFile(join(root, "new.txt"), "After merge\n");
    const review = await captureReviewCandidate(root, { baseRef: "refs/heads/main", head: { kind: "worktree" } });
    expect(review.ancestor).toBe(target);
    expect(review.head).toBe(git("rev-parse", "HEAD"));
    expect(review.diff).not.toContain("Target only");
    expect(review.diff).toContain("Before merge");
    expect(review.diff).toContain("After merge");
    expect(await getWorktreeReviewDiff(root, "stale", "refs/heads/main")).toBe(review.diff);
    git("branch", "-D", "main");
    await expect(getWorktreeReviewDiff(root, "stale", "refs/heads/main")).rejects.toThrow("unavailable");
});

test("review rejects a local target that diverged from the fetched execution base", async () => {
    const root = await mkdtemp(join(tmpdir(), "review-target-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-qm", "start");
    git("switch", "-qc", "execution");
    await writeFile(join(root, "incoming.txt"), "Fetched target change\n");
    git("add", "incoming.txt");
    git("commit", "-qm", "Fetched target tip");
    const initialTargetCommit = git("rev-parse", "HEAD");
    const review = () => getWorktreeReviewDiff(root, "main", "refs/heads/main", initialTargetCommit);
    expect(await review()).toBe("");

    git("switch", "-q", "main");
    await writeFile(join(root, "local.txt"), "Local target change\n");
    git("add", "local.txt");
    git("commit", "-qm", "Advance local target independently");
    git("switch", "-q", "execution");
    await expect(review()).rejects.toThrow(
        "The review target has diverged from the upstream commit used to start execution.",
    );

    git("switch", "-q", "main");
    git("merge", "-q", "--no-edit", initialTargetCommit);
    git("switch", "-q", "execution");
    git("merge", "-q", "--ff-only", "main");
    expect(await review()).toBe("");
});
