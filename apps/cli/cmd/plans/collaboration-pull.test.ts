import assert from "node:assert/strict";
import { test } from "node:test";
import { formatPullComments } from "./collaboration-pull.ts";

test("pull displays comments, selected text and unreadable comment IDs", () => {
    const output = formatPullComments([
        {
            id: "c1",
            schemaVersion: 1,
            createdAt: "now",
            resolved: false,
            readable: true,
            type: "global_comment",
            displayName: "Alice",
            body: "Clarify scope.",
        },
        {
            id: "c2",
            schemaVersion: 1,
            createdAt: "later",
            resolved: true,
            readable: true,
            type: "comment",
            displayName: "Bob",
            body: "Inline note.",
            originalText: "selected part of the Plan",
        },
        { id: "c3", createdAt: "bad", resolved: false, readable: false, error: "tampered" },
    ]);

    assert.match(output, /Alice\nClarify scope/);
    assert.match(output, /Bob \(resolved\)\nSelected text: selected part of the Plan\nInline note/);
    assert.match(output, /Unreadable comment c3/);
});

test("pull redacts credentials from review comments before printing", () => {
    const output = formatPullComments([
        {
            id: "c1",
            schemaVersion: 1,
            createdAt: "now",
            resolved: false,
            readable: true,
            type: "global_comment",
            displayName: "Alice",
            body: "See https://plans.example/p/demo#key=secret-key&cap=secret-cap&role=maintainer",
        },
    ]);
    assert.ok(!output.includes("secret-key"));
    assert.ok(!output.includes("secret-cap"));
});
