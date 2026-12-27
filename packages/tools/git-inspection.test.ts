import { deepStrictEqual, equal, match } from "node:assert/strict";
import { test } from "node:test";
import { toolRegistry } from "@runwield/tools";

const gitStatus = toolRegistry.get("git_status");
const gitDiff = toolRegistry.get("git_diff");

test("git_status validates input, rejects option-like and NUL values, and builds deterministic args", () => {
    const valid = gitStatus.validate({});
    equal(valid.ok, true);
    if (valid.ok) {
        deepStrictEqual(gitStatus.buildArgs(valid.value), [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
        ]);
    }

    const scoped = gitStatus.validate({ path: "src/app.ts", includeUntracked: false, maxUntracked: 5 });
    equal(scoped.ok, true);
    if (scoped.ok) {
        deepStrictEqual(gitStatus.buildArgs(scoped.value), [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=no",
            "--",
            "src/app.ts",
        ]);
    }

    equal(gitStatus.validate({ path: "--short" }).ok, false);
    equal(gitStatus.validate({ path: " -uall" }).ok, false);
    equal(gitStatus.validate({ path: "a\0b" }).ok, false);
    equal(gitStatus.validate({ maxUntracked: -1 }).ok, false);
    equal(gitStatus.validate({ maxUntracked: 1001 }).ok, false);
});

test("git_status parses porcelain v2 headers, renames, conflicts, and untracked caps", () => {
    const raw = [
        "# branch.oid 0123456789abcdef",
        "# branch.head feature/git-tools",
        "# branch.upstream origin/feature/git-tools",
        "# branch.ab +3 -1",
        "1 .M N... 100644 100644 100644 aaa bbb src/unstaged.ts",
        "2 R. N... 100644 100644 100644 aaa bbb R100 src/new.ts",
        "src/old.ts",
        "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.ts",
        "? untracked-1.txt",
        "? untracked-2.txt",
        "? untracked-3.txt",
        "",
    ].join("\0");

    const parsed = gitStatus.parse(raw, { maxUntracked: 2, operation: "merge" });
    deepStrictEqual(parsed, {
        branch: "feature/git-tools",
        oid: "0123456789abcdef",
        detached: false,
        unborn: false,
        upstream: "origin/feature/git-tools",
        ahead: 3,
        behind: 1,
        operation: "merge",
        clean: false,
        conflicted: ["src/conflict.ts"],
        staged: [{ path: "src/new.ts", status: "R", oldPath: "src/old.ts" }],
        unstaged: [{ path: "src/unstaged.ts", status: "M" }],
        untracked: ["untracked-1.txt", "untracked-2.txt"],
        untrackedTotal: 3,
        untrackedTruncated: true,
    });
});

test("git_diff validates scopes, target rules, and unsafe arguments", () => {
    equal(gitDiff.validate({ scope: "range" }).ok, false);
    equal(gitDiff.validate({ scope: "unstaged", target: "HEAD" }).ok, false);
    equal(gitDiff.validate({ scope: "range", target: "--output=/tmp/x" }).ok, false);
    equal(gitDiff.validate({ scope: "range", target: "HEAD..--output=/tmp/x" }).ok, false);
    equal(gitDiff.validate({ scope: "range", target: "HEAD.." }).ok, false);
    equal(gitDiff.validate({ scope: "range", target: "a..b..c" }).ok, false);
    equal(gitDiff.validate({ paths: ["--ext-diff"] }).ok, false);
    equal(gitDiff.validate({ exclude: ["-x"] }).ok, false);
    equal(gitDiff.validate({ paths: ["a\0b"] }).ok, false);
    equal(gitDiff.validate({ maxBytes: 100 }).ok, false);
    equal(gitDiff.validate({ maxBytes: 70_000 }).ok, false);
    equal(gitDiff.validate({ contextLines: 21 }).ok, false);

    const range = gitDiff.validate({ scope: "range", target: "main...HEAD", mode: "patch", contextLines: 5 });
    equal(range.ok, true);
    if (range.ok) {
        deepStrictEqual(range.value.parsedTarget?.endpoints, ["main", "HEAD"]);
        deepStrictEqual(gitDiff.buildArgs(range.value, "patch"), [
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-relative",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "-U5",
            "main...HEAD",
        ]);
    }

    const unbornAll = gitDiff.validate({ scope: "all" });
    equal(unbornAll.ok, true);
    if (unbornAll.ok) {
        deepStrictEqual(gitDiff.buildScopeArgs(unbornAll.value, { unbornHead: true }), [gitDiff.emptyTreeOid]);
    }
});

test("git_diff parses numstat and name-status summaries including binary and renames", () => {
    const numstat = [
        "10\t2\tsrc/app.ts",
        "-\t-\tassets/logo.png",
        "3\t1\t",
        "src/old-name.ts",
        "src/new-name.ts",
        "",
    ].join("\0");
    const nameStatus = [
        "M",
        "src/app.ts",
        "A",
        "assets/logo.png",
        "R090",
        "src/old-name.ts",
        "src/new-name.ts",
        "",
    ].join("\0");

    const summary = gitDiff.parseSummary("staged", numstat, nameStatus);
    deepStrictEqual(summary, {
        scope: "staged",
        files: [
            { path: "src/app.ts", status: "modified", added: 10, deleted: 2, binary: false },
            { path: "assets/logo.png", status: "added", added: null, deleted: null, binary: true },
            {
                path: "src/new-name.ts",
                status: "renamed",
                oldPath: "src/old-name.ts",
                added: 3,
                deleted: 1,
                binary: false,
            },
        ],
        totals: { files: 3, added: 13, deleted: 3, binaryFiles: 1 },
    });
});

test("git_diff filters default generated noise unless overridden while always applying exclude", () => {
    const entries = [
        { path: "src/main.ts", status: "modified" as const },
        { path: "bun.lock", status: "modified" as const },
        { path: "dist/app.min.js", status: "modified" as const },
        { path: "packages/ui/button.snap", status: "modified" as const },
    ];

    const defaultPart = gitDiff.partitionPatchPaths(entries, {});
    deepStrictEqual(
        defaultPart.kept.map((entry) => entry.path),
        ["src/main.ts"],
    );
    deepStrictEqual(defaultPart.skippedGenerated, ["bun.lock", "dist/app.min.js", "packages/ui/button.snap"]);

    const explicitPathPart = gitDiff.partitionPatchPaths(entries, { paths: ["bun.lock"], exclude: ["dist/*.min.js"] });
    deepStrictEqual(
        explicitPathPart.kept.map((entry) => entry.path),
        ["src/main.ts", "bun.lock"],
    );
    deepStrictEqual(explicitPathPart.excluded, ["dist/app.min.js"]);
    deepStrictEqual(explicitPathPart.skippedGenerated, ["packages/ui/button.snap"]);

    const includeGeneratedPart = gitDiff.partitionPatchPaths(entries, {
        includeGenerated: true,
        exclude: ["bun.lock"],
    });
    deepStrictEqual(
        includeGeneratedPart.kept.map((entry) => entry.path),
        ["src/main.ts", "dist/app.min.js", "packages/ui/button.snap"],
    );
    deepStrictEqual(includeGeneratedPart.excluded, ["bun.lock"]);
});

test("git_diff pages patch output on UTF-8 boundaries and reports omitted files and notices", () => {
    const patch = [
        "diff --git a/a.txt b/a.txt",
        "--- a/a.txt",
        "+++ b/a.txt",
        "@@ -1 +1 @@",
        `+${"é".repeat(160)}`,
        "diff --git a/b.txt b/b.txt",
        "--- a/b.txt",
        "+++ b/b.txt",
        "@@ -1 +1 @@",
        "+second file",
        "",
    ].join("\n");

    const page1 = gitDiff.formatPatchPage(patch, {
        offsetBytes: 0,
        maxBytes: 256,
        skippedGenerated: ["bun.lock"],
    });
    equal(page1.truncated, true);
    equal(page1.returnedBytes <= 256, true);
    equal(page1.text.includes("\uFFFD"), false);
    match(page1.text, /Skipped 1 generated file\(s\): bun\.lock/);
    match(page1.text, /Omitted files after cut: b\.txt/);
    equal(page1.nextOffsetBytes !== null, true);

    const page2 = gitDiff.formatPatchPage(patch, {
        offsetBytes: page1.nextOffsetBytes!,
        maxBytes: 1024,
    });
    equal(page2.truncated, false);
    equal(page2.text.includes("\uFFFD"), false);
    match(page2.text, /\+second file/);
});
