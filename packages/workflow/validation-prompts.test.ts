import { test } from "node:test";
import { assertStringIncludes } from "../../test-support/assertions.ts";
import { reviewerPrompt } from "./validation-semantic.ts";

test("the Reviewer gets the approved Plan and instructions for reading the implementation", () => {
    const diff = "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n";
    const prompt = reviewerPrompt("# Plan\n\nUpdate the screen.", diff, { items: [], sequence: 0 });
    assertStringIncludes(prompt, "Update the screen.");
    assertStringIncludes(prompt, "file.txt");
    assertStringIncludes(prompt, "review_diff");
    assertStringIncludes(prompt, "review_complete");
});
