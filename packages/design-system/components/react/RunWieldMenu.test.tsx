import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { assertEquals, assertStringIncludes } from "../../../../test-support/assertions.ts";
import { RunWieldMenu } from "./RunWieldMenu.tsx";

test("WS-PLAN-6: RunWieldMenu renders the hamburger icon by default and replaces it when a custom icon is passed", () => {
    const hamburger = 'd="M4 6h16M4 12h16M4 18h16"';
    const defaultMenu = renderToStaticMarkup(<RunWieldMenu label="Options">Settings</RunWieldMenu>);
    const customMenu = renderToStaticMarkup(
        <RunWieldMenu
            label="Execution options"
            icon={
                <svg aria-hidden="true">
                    <path d="M2 4h8M6 2v4" />
                </svg>
            }
        >
            Execution Agent
        </RunWieldMenu>,
    );
    assertStringIncludes(defaultMenu, hamburger);
    assertStringIncludes(customMenu, 'aria-label="Execution options"');
    assertStringIncludes(customMenu, 'd="M2 4h8M6 2v4"');
    assertEquals(customMenu.includes(hamburger), false);
});
