import { readFile as fsReadFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { reviewEditorSource } from "../../../scripts/plannotator-review-source.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "../../../test-support/assertions.ts";

const plannotator = new URL("../../../third_party/plannotator/", import.meta.url);
const component = fileURLToPath(new URL("packages/review-editor/components/AllFilesCodeView.tsx", plannotator));
const plannotatorPath = fileURLToPath(plannotator);

test("review build adapts the pinned component without changing its source", async () => {
    const source = await fsReadFile(component, "utf8");
    const result = reviewEditorSource(plannotatorPath, component, source);
    if (!result) throw new Error("Review component must be adapted.");
    assertStringIncludes(result, "rememberedCollapse.current.set(filePath, collapsed)");
    assertStringIncludes(result, "rememberedCollapse.get(file.path) ?? (seedCollapsed");
    assertStringIncludes(result, "identity.items.every(item => item.collapsed === true)");
    assertEquals(await fsReadFile(component, "utf8"), source);
});

test("review build accepts a CRLF checkout of the pinned component", async () => {
    const source = (await fsReadFile(component, "utf8")).replaceAll("\r\n", "\n");
    assertEquals(reviewEditorSource(plannotatorPath, component, source.replaceAll("\n", "\r\n")),
        reviewEditorSource(plannotatorPath, component, source));
});

test("review build leaves other components unchanged", () => {
    const other = fileURLToPath(new URL("packages/review-editor/components/Other.tsx", plannotator));
    assertEquals(reviewEditorSource(plannotatorPath, other, "export const other = 1;"), undefined);
});

test("review build rejects an incompatible upstream component", () => {
    assertThrows(
        () => reviewEditorSource(plannotatorPath, component, "export const changed = 1;"),
        Error,
        "The pinned Plannotator source changed",
    );
});
