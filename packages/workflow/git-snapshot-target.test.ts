import { test, expect } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
    captureReviewCandidate,
    getWorktreeReviewDiff,
    readWorktreeReviewBaseFile,
    WorktreeReviewTargetError,
} from "@runwield/projects";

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

test("review recovers when local target diverges from the fetched execution base", async () => {
    const root = await mkdtemp(join(tmpdir(), "review-target-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(join(root, "shared.txt"), "shared\n");
    git("add", "shared.txt");
    git("commit", "-qm", "start");

    git("switch", "-qc", "execution");
    await writeFile(join(root, "incoming.txt"), "Fetched target change\n");
    await writeFile(join(root, "shared.txt"), "upstream\n");
    git("add", "incoming.txt", "shared.txt");
    git("commit", "-qm", "Fetched target tip");
    const initialTargetCommit = git("rev-parse", "HEAD");
    const review = () => getWorktreeReviewDiff(root, "main", "refs/heads/main", initialTargetCommit);
    expect(await review()).toBe("");

    // Advance local main independently so it diverges from initialTargetCommit while sharing history.
    git("switch", "-q", "main");
    await writeFile(join(root, "local.txt"), "Local target change\n");
    git("add", "local.txt");
    git("commit", "-qm", "Advance local target independently");
    const localTargetCommit = git("rev-parse", "HEAD");

    // (1) Standard diverged local main: ancestor stays initialTargetCommit and before-file matches it.
    git("switch", "-q", "execution");
    await writeFile(join(root, "feature.txt"), "Feature change\n");
    await writeFile(join(root, "shared.txt"), "feature\n");
    git("add", "feature.txt", "shared.txt");
    git("commit", "-qm", "Feature implementation");
    const featureCommit = git("rev-parse", "HEAD");
    const candidate = await captureReviewCandidate(root, {
        baseRef: "refs/heads/main",
        initialTargetCommit,
        head: { kind: "worktree" },
    });
    expect(candidate.ancestor).toBe(initialTargetCommit);
    expect(candidate.diff).toContain("Feature change");
    expect(candidate.diff).not.toContain("Fetched target change");
    expect(candidate.diff).not.toContain("Local target change");
    expect(await review()).toBe(candidate.diff);
    expect(await readWorktreeReviewBaseFile(root, "main", "shared.txt", "refs/heads/main", initialTargetCommit)).toBe(
        "upstream\n",
    );

    // (2) Execution rebased onto diverged local main: ancestor becomes local main and excludes its commit.
    git("switch", "-qc", "rebased", localTargetCommit);
    await writeFile(join(root, "rebased.txt"), "Rebased change\n");
    git("add", "rebased.txt");
    git("commit", "-qm", "Rebased implementation");
    const rebased = await captureReviewCandidate(root, {
        baseRef: "refs/heads/main",
        initialTargetCommit,
        head: { kind: "worktree" },
    });
    expect(rebased.ancestor).toBe(localTargetCommit);
    expect(rebased.diff).toContain("Rebased change");
    expect(rebased.diff).not.toContain("Local target change");
    expect(rebased.diff).not.toContain("Fetched target change");

    // (3) Execution merges both diverged tips while local main still omits initialTargetCommit: reject.
    git("switch", "-qc", "both-tips", featureCommit);
    git("merge", "-q", "--no-edit", "main");
    await expect(review()).rejects.toBeInstanceOf(WorktreeReviewTargetError);

    // (4) After local main merges initialTargetCommit and execution fast-forwards to main: empty diff.
    git("switch", "-q", "main");
    git("merge", "-q", "--no-edit", initialTargetCommit);
    git("switch", "-qc", "caught-up", initialTargetCommit);
    git("merge", "-q", "--ff-only", "main");
    expect(await review()).toBe("");
});
