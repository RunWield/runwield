import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readJUnitResults } from "./junit-results.ts";

const fixtures = join(import.meta.dir, "fixtures", "junit");
const cases = {
    "bun.xml": [
        { name: "labels <small> & \"large\" 'items'", className: "cart & stock", status: "passed" },
        { name: "deferred", className: "", status: "skipped" },
    ],
    "pytest.xml": [
        { name: "test_empty_cart", className: "test_cart.TestPayment", status: "passed" },
        { name: "test_refund[<0]", className: "test_cart.TestPayment", status: "failed" },
        { name: "test_declined", className: "test_cart.TestPayment", status: "failed" },
        { name: "test_cash", className: "test_cart.TestPayment", status: "skipped" },
    ],
    "nested/cucumber.xml": [
        { name: "ORDER-1: Create an order for José", className: "Customer orders", status: "passed" },
        { name: "ORDER-2: Change the order", className: "", status: "passed" },
    ],
};

for (const [file, testCases] of Object.entries(cases)) {
    test(`reads exact JUnit cases from ${file}`, async () => {
        assert.deepEqual(await readJUnitResults([join(fixtures, file)]), {
            testCases,
            errors: [],
            filesRead: 1,
            staleFiles: 0,
        });
    });
}

test("reads nested JUnit files and reports malformed reports without taking partial results", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const broken = join(root, "broken.xml");
    await writeFile(broken, '<testsuite><testcase name="unfinished" /></testsuites>');
    await writeFile(join(root, "summary.json"), "not XML");
    const result = await readJUnitResults([fixtures, root]);
    assert.deepEqual(result.testCases, [...cases["bun.xml"], ...cases["nested/cucumber.xml"], ...cases["pytest.xml"]]);
    assert.equal(result.filesRead, 3);
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(broken));
});
