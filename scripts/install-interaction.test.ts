import { bashFixturePath } from "./bash-fixture.ts";
import { test } from "node:test";
import { rm as fsRm } from "node:fs/promises";
import { assertEquals, assertStringIncludes } from "../test-support/assertions.ts";

import { createFixture, runInstaller } from "./install-test-helpers.ts";

test("install.sh non-interactive mode prints one PATH recommendation without prompts", async () => {
    const fixture = await createFixture();
    try {
        const result = await runInstaller(fixture);
        assertEquals(result.code, 0, `${result.stdout}\n${result.stderr}`);
        assertStringIncludes(result.stdout, "Restart your shell or run:");
        assertStringIncludes(result.stdout, `export PATH=\"${bashFixturePath(fixture.installDir)}:$PATH\"`);
        assertEquals(result.stdout.includes("Add " + bashFixturePath(fixture.installDir) + " to your PATH"), false);
    } finally {
        await fsRm(fixture.root, { recursive: true });
    }
});
