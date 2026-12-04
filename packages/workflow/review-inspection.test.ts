import { test } from "node:test";
import { assertEquals, assertThrows } from "../../test-support/assertions.ts";
import { type ReviewDiffSize, type ReviewDiffSpan, ReviewInspection } from "./state.ts";

const FILES: ReviewDiffSize[] = [{ scope: "repair", path: "a", byteLength: 40 }];
const SPAN: ReviewDiffSpan = { scope: "repair", path: "a", start: 0, end: 40 };

test("recorded full coverage accepts overlaps and leaves no feedback", () => {
    const inspection = ReviewInspection.fromRecorded(FILES, "repair", [
        { ...SPAN, start: 20 },
        { ...SPAN, end: 25 },
        { ...SPAN, start: 20, end: 25 },
        { ...SPAN, start: 40 },
    ]);
    assertEquals(inspection.unread(), []);
    assertEquals(inspection.feedback(), "");
    assertEquals(ReviewInspection.fromRecorded([], "full", []).unread(), []);
});

test("empty recorded coverage does not satisfy inspection", () => {
    const inspection = ReviewInspection.fromRecorded(FILES, "repair", []);
    const expectedUnread = [{ ...SPAN, byteLength: 40 }];
    assertEquals(inspection.unread(), expectedUnread);
});

test("recorded coverage rejects another scope even if that scope exists in the diff", () => {
    assertThrows(
        () =>
            ReviewInspection.fromRecorded([...FILES, { ...FILES[0], scope: "full" }], "repair", [
                {
                    ...SPAN,
                    scope: "full",
                },
            ]),
        Error,
        "Invalid review coverage scope: full; required repair.",
    );
});

test("recorded coverage requires exact diff paths, not suffixes or other files", () => {
    for (const path of ["missing", "../a", "", "b"]) {
        assertThrows(
            () => ReviewInspection.fromRecorded(FILES, "repair", [{ ...SPAN, path }]),
            Error,
            "Invalid review coverage path:",
        );
    }
    assertThrows(
        () => ReviewInspection.fromRecorded([{ ...FILES[0], path: "src/a" }], "repair", [SPAN]),
        Error,
        "Invalid review coverage path: a.",
    );
});

const BAD_RANGES: [string, number, number][] = [
    ["negative start", -1, 40],
    ["negative end", 0, -1],
    ["reversed", 20, 10],
    ["beyond actual diff", 0, 41],
    ["start beyond EOF", 41, 41],
    ["fractional start", 0.5, 40],
    ["fractional end", 0, 39.5],
    ["NaN", NaN, 40],
    ["infinite", 0, Infinity],
    ["unsafe integer", 0, Number.MAX_SAFE_INTEGER + 1],
];
for (const [label, start, end] of BAD_RANGES) {
    test(`recorded coverage rejects ${label}`, () => {
        assertThrows(
            () => ReviewInspection.fromRecorded(FILES, "repair", [{ ...SPAN, start, end }]),
            Error,
            "Invalid review coverage range for a:",
        );
    });
}
