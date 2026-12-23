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

for (const [kind, markup] of [
    ["attribute", '<testcase name="CORE-VAL-1" 1="bad" />'],
    ["element", '<testcase name="CORE-VAL-1"><1bad /></testcase>'],
]) {
    test(`R1-11: rejects JUnit evidence with a digit at the start of an XML ${kind} name`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const path = join(root, "invalid-name.xml");
        await writeFile(path, `<testsuite>${markup}</testsuite>`);
        const result = await readJUnitResults([path]);
        assert.deepEqual(result.testCases, []);
        assert.equal(result.filesRead, 0);
        assert.equal(result.errors.length, 1);
        assert.ok(result.errors[0].includes(path));
    });
}

for (const [kind, xml] of [
    ["a digit-led processing instruction target", '<?1bad?><testsuite><testcase name="CORE-VAL-1"/></testsuite>'],
    ["a nonbreaking space before an attribute", '<testsuite><testcase\u00a0name="CORE-VAL-1"/></testsuite>'],
]) {
    test(`R1-11: rejects fresh JUnit evidence with ${kind}`, async (t) => {
        const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const path = join(root, "invalid.xml");
        await writeFile(path, xml);
        const result = await readJUnitResults([path], 0);
        assert.deepEqual(result.testCases, []);
        assert.equal(result.filesRead, 0);
        assert.equal(result.staleFiles, 0);
        assert.equal(result.errors.length, 1);
        assert.ok(result.errors[0].includes(path));
    });
}

test("rejects a JUnit report with a literal CDATA terminator in ordinary log text", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "invalid-log.xml");
    await writeFile(path, '<testsuite><testcase name="PLAN-1"><system-out>]]></system-out></testcase></testsuite>');
    const result = await readJUnitResults([path]);
    assert.deepEqual(result.testCases, []);
    assert.equal(result.filesRead, 0);
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(path));
});

test("rejects a JUnit report with two consecutive hyphens inside an XML comment", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "invalid-comment.xml");
    await writeFile(path, '<testsuite><!-- a--b --><testcase name="PLAN-1"/></testsuite>');
    const result = await readJUnitResults([path]);
    assert.deepEqual(result.testCases, []);
    assert.equal(result.filesRead, 0);
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(path));
});

test("accepts an escaped CDATA terminator in ordinary text and a real CDATA section", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "valid-log.xml");
    await writeFile(
        path,
        '<testsuite><testcase name="PLAN-1: ]]>"><system-out>]]&gt;<![CDATA[log]]></system-out></testcase></testsuite>',
    );
    assert.deepEqual(await readJUnitResults([path]), {
        testCases: [{ name: "PLAN-1: ]]>", className: "", status: "passed" }],
        errors: [],
        filesRead: 1,
        staleFiles: 0,
    });
});

test("reports a literal NUL in a JUnit log and does not accept the test result", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "runwield-junit-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "invalid-character.xml");
    await writeFile(
        path,
        '<testsuite><testcase name="PLAN-1"><system-out>bad\0log</system-out></testcase></testsuite>',
    );
    const result = await readJUnitResults([path]);
    assert.deepEqual(result.testCases, []);
    assert.equal(result.filesRead, 0);
    assert.equal(result.errors.length, 1);
    assert.ok(result.errors[0].includes(path));
});
