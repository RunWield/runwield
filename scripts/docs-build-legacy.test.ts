import { test } from "node:test";
import { verifyDocumentationRebuild } from "./docs-workflow-fixture.ts";

test("legacy documentation rebuilds the real source with frozen tooling", async () => {
    await verifyDocumentationRebuild("legacy");
});
