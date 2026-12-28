import { test } from "node:test";
import { assertEquals, assertStringIncludes, assertThrows } from "../../test-support/assertions.ts";
import {
    buildDiffInspectionSection,
    getDiffCoverage,
    getFileDiff,
    parseDiffFiles,
    readReviewDiff,
    requiredReviewDiffFiles,
    ReviewDiffParseError,
} from "@runwield/workflow/review";
import { type ReviewDiffSpan, ReviewInspection, createLedger } from "./state.ts";
import { type ValidationHostRequest, ValidationHostRejected } from "./host-contract.ts";
import { validateReviewerResponse } from "./validation-semantic.ts";

const SAMPLE_INLINE_DIFF = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,2 +1,2 @@
-old line
+new line
 context

diff --git a/src/b.js b/src/b.js
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/b.js
@@ -0,0 +1,2 @@
+added line
+another added line

diff --git a/src/c.js b/src/c.js
deleted file mode 100644
index 4444444..0000000
--- a/src/c.js
+++ /dev/null
@@ -1,2 +0,0 @@
-deleted line
-another deleted line

diff --git a/src/old.js b/src/new.js
similarity index 88%
rename from src/old.js
rename to src/new.js
index 5555555..6666666 100644
--- a/src/old.js
+++ b/src/new.js
@@ -1 +1 @@
-old name
+new name

diff --git a/src/binary.png b/src/binary.png
new file mode 100644
index 0000000..7777777
Binary files /dev/null and b/src/binary.png differ
`;

test("buildDiffInspectionSection lists changed files without inlining the diff", () => {
    const section = buildDiffInspectionSection(SAMPLE_INLINE_DIFF);

    // The diff is never inlined — the Reviewer reads it through review_diff.
    assertEquals(section.includes("new line"), false);
    assertEquals(section.includes("brand new"), false);
    assertEquals(section.includes("removed line1"), false);

    assertStringIncludes(section, "src/a.js");
    assertStringIncludes(section, "src/b.js");
    assertStringIncludes(section, "src/c.js");
    assertStringIncludes(section, "review_diff");
});

test("buildDiffInspectionSection documents the repair scope only when one exists", () => {
    assertEquals(buildDiffInspectionSection(SAMPLE_INLINE_DIFF).includes('scope: "repair"'), false);
    assertStringIncludes(buildDiffInspectionSection(SAMPLE_INLINE_DIFF, { hasRepairScope: true }), 'scope: "repair"');
});

test("CORE-REV-10: review_diff list labels inherited changes and still shows their full diff", () => {
    const parent = "c9eb37fafbfbea56897bb93a75b37bca26b747a9";
    const label = "Inherited change from c9eb37f — reading optional";
    const diffs = {
        full: SAMPLE_INLINE_DIFF,
        repair: SAMPLE_INLINE_DIFF,
        inherited: [
            { path: "src/c.js", sourcePath: "src/c.js", parent },
            { path: "src/new.js", sourcePath: "src/new.js", parent },
        ],
    };
    const [deleted, renamed] = parseDiffFiles(diffs.full).filter(({ path }) =>
        ["src/c.js", "src/new.js"].includes(path),
    );
    assertEquals(deleted.sourcePath, "src/c.js");
    assertEquals(renamed.sourcePath, "src/old.js");
    const list = readReviewDiff(diffs, { command: "list" }).text;
    assertStringIncludes(list.split("\n").find((line) => line.includes("src/c.js")) ?? "", label);
    assertEquals(
        list
            .split("\n")
            .find((line) => line.includes("src/new.js"))
            ?.includes(label),
        false,
    );
    const show = readReviewDiff(diffs, { command: "show", path: "src/c.js" });
    assertStringIncludes(show.text, deleted.text);
    assertEquals(show.coverage, { scope: "full", path: "src/c.js", start: 0, end: deleted.byteLength });

    const section = buildDiffInspectionSection(diffs.full, { inherited: diffs.inherited });
    assertStringIncludes(section.split("\n").find((line) => line.includes("src/c.js")) ?? "", label);
    assertEquals(
        section
            .split("\n")
            .find((line) => line.includes("src/new.js"))
            ?.includes(label),
        false,
    );
    assertStringIncludes(section, "Read every file without the Inherited change label in full");
    assertStringIncludes(section, "`show` still returns the full diff for inherited changes.");
    assertEquals(readReviewDiff(diffs, { command: "list", scope: "repair" }).text.includes(label), false);

    const withBothPaths = {
        ...diffs,
        inherited: [...diffs.inherited, { path: "src/old.js", sourcePath: "src/old.js", parent }],
    };
    const bothList = readReviewDiff(withBothPaths, { command: "list" }).text;
    assertStringIncludes(bothList.split("\n").find((line) => line.includes("src/new.js")) ?? "", label);
});

test("a repair verdict still requires reads of a path labeled inherited in the full patch", () => {
    const [file] = parseDiffFiles(SAMPLE_INLINE_DIFF);
    const request: Extract<ValidationHostRequest, { kind: "reviewer" }> = {
        kind: "reviewer",
        identity: {
            attemptId: "attempt",
            generation: "round-3",
            semanticRound: 3,
            reviewMode: "verify",
            correctionCount: 0,
            diffHash: "candidate",
        },
        prompt: "",
        cwd: "",
        reviewMode: "verify",
        requiredScope: "repair",
        fullDiff: SAMPLE_INLINE_DIFF,
        repairDiff: file.text,
        inherited: [{ path: file.path, sourcePath: file.path, parent: "c9eb37f" }],
    };
    const ledger = createLedger();
    const verdict = { kind: "reviewer" as const, identity: request.identity, outcome: { approved: true } };
    assertThrows(
        () => validateReviewerResponse(request, { ...verdict, coverage: [] }, ledger),
        ValidationHostRejected,
        "src/a.js (repair), unread bytes",
    );
    const span = { scope: "repair" as const, path: file.path, start: 0, end: file.byteLength };
    assertEquals(validateReviewerResponse(request, { ...verdict, coverage: [span] }, ledger)?.approved, true);
});

test("required review files are empty only for an empty patch", () => {
    assertEquals(requiredReviewDiffFiles(""), []);
    assertEquals(requiredReviewDiffFiles("  \n"), []);
    assertEquals(requiredReviewDiffFiles(SAMPLE_INLINE_DIFF), parseDiffFiles(SAMPLE_INLINE_DIFF));
});

for (const text of [
    "diff --git x/f y/f\n-old\n+new\n",
    "diff --git f f\n-old\n+new\n",
    "\x1b[1mdiff --git a/f b/f\x1b[m\n-old\n+new\n",
    "external diff output",
]) {
    test(`required review files reject unreadable content: ${JSON.stringify(text)}`, () => {
        assertThrows(() => requiredReviewDiffFiles(text), ReviewDiffParseError, "The change was not approved");
        assertEquals(parseDiffFiles(text), []);
    });
}

test("recorded inspection matches live pages for unread bytes and correction text", () => {
    const entries = parseDiffFiles("diff --git a/a b/a\n@@ -1 +1 @@\n-x\n+😀\n");
    const files = [{ scope: "repair" as const, path: "a", byteLength: 40 }];
    const live = new ReviewInspection(files);
    const spans: ReviewDiffSpan[] = [];
    // Out-of-order and repeated reads must merge just as they do live.
    for (const options of [{ offsetBytes: 37, maxBytes: 1 }, { offsetBytes: 37, maxBytes: 1 }, { maxBytes: 10 }]) {
        const page = getFileDiff(entries, "a", options);
        if (!page.found) throw new Error(page.message);
        const span = getDiffCoverage(page, "repair");
        if (!span) throw new Error("Expected coverage");
        spans.push(span);
        live.record(span.scope, span.path, span.start, span.end);
    }
    const rebuilt = ReviewInspection.fromRecorded(files, "repair", spans);
    const expectedUnread = [
        { scope: "repair", path: "a", byteLength: 40, start: 10, end: 35 },
        { scope: "repair", path: "a", byteLength: 40, start: 39, end: 40 },
    ];
    assertEquals(rebuilt.unread(), expectedUnread);
    assertEquals(rebuilt.unread(), live.unread());
    assertEquals(rebuilt.feedback(), live.feedback());
    assertEquals(
        rebuilt.feedback(),
        "Review is incomplete. Read every remaining diff chunk before approving or rejecting. Keep findings already collected.\n" +
            'a (repair), unread bytes 10–34: review_diff({"command":"show","scope":"repair","path":"a","offsetBytes":10,"maxBytes":256})\n' +
            'a (repair), unread bytes 39–39: review_diff({"command":"show","scope":"repair","path":"a","offsetBytes":39,"maxBytes":256})\n' +
            "After reading these chunks, call review_complete again. Listing files does not count as reading them.",
    );
});
