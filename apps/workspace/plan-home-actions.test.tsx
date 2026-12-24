import { test } from "node:test";
import { deepEqual, equal, match, ok } from "node:assert/strict";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { loadReaderIslands } from "./testing/reader-islands.ts";
import { withProcessGlobalTestLock } from "../../test-support/process-global-lock.ts";

const home = "/projects/project-fixture/plans/selected";
const progressUrl = "/api/owner" + home + "/progress";
const workflowUrl = "/api/owner" + home + "/workflow";
const sessionUrl = "/projects/project-fixture/sessions/working";
const reviewUrl = `${home}?session=working&operation=review&interaction=decision`;
const draft = {
    plan: { status: "draft" },
    session: null,
    sessionHref: "",
    draftActions: true,
    expectedRevision: "revision-fixture",
};
const children = [
    { id: "z", title: "Zebra first", href: "/projects/project-fixture/plans/z" },
    { id: "a", title: "Ant second", href: "/projects/project-fixture/plans/a" },
];

interface InitialPlan {
    status?: string;
    type?: string;
    children?: typeof children;
}

interface IslandRequest {
    path: string;
    method: string;
    body: string;
}

interface PlanHomeBrowser {
    sidebar: HTMLElement;
    requests: IslandRequest[];
    locations: string[];
    linkNavigations: string[];
    settled: (response: Response) => Promise<void>;
    button: (label: string) => HTMLButtonElement;
    poll: (response: Response) => Promise<void>;
    setActionResponse: (response: Promise<Response>) => void;
}

async function withPlanHome(initial: InitialPlan, check: (browser: PlanHomeBrowser) => Promise<void>) {
    await withProcessGlobalTestLock(async () => {
        const browser = new Window({ url: `http://workspace.test${home}` });
        const names = [
            "window",
            "document",
            "navigator",
            "localStorage",
            "HTMLElement",
            "customElements",
            "Element",
            "Node",
            "MutationObserver",
            "ResizeObserver",
            "IntersectionObserver",
            "getComputedStyle",
            "matchMedia",
            "requestAnimationFrame",
            "cancelAnimationFrame",
            "addEventListener",
            "removeEventListener",
        ] as const;
        const previous = new Map(
            [...names, "fetch", "location", "IS_REACT_ACT_ENVIRONMENT", "setInterval"].map((name) => [
                name,
                Object.getOwnPropertyDescriptor(globalThis, name),
            ]),
        );
        const install = (name: string, value: NonNullable<PropertyDescriptor["value"]>) =>
            Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
        const requests: IslandRequest[] = [];
        const locations: string[] = [];
        const linkNavigations: string[] = [];
        browser.open = (url) => {
            if (url) linkNavigations.push(String(url));
            return null;
        };
        let progress = Promise.withResolvers<Response>();
        let poll: (() => Promise<void>) | undefined;
        const setInterval = globalThis.setInterval;
        install("setInterval", (callback: () => Promise<void>, delay: number) => {
            if (delay === 5000) poll = callback;
            return setInterval(callback, delay);
        });
        let actionResponse = Promise.resolve(Response.json({}));
        for (const name of names) {
            const value = browser[name];
            install(name, typeof value === "function" && !/^[A-Z]/.test(name) ? value.bind(browser) : value);
        }
        install("location", { href: browser.location.href, assign: (url: string) => locations.push(url) });
        install("IS_REACT_ACT_ENVIRONMENT", true);
        install("fetch", (url: string, options: RequestInit) => {
            requests.push({ path: url, method: options.method || "GET", body: String(options.body || "") });
            return url === progressUrl ? progress.promise : actionResponse;
        });
        const container = globalThis.document.createElement("div");
        const root = createRoot(container);
        try {
            globalThis.document.body.append(container);
            const { PlanHomeSurface } = await loadReaderIslands();
            await act(() =>
                root.render(
                    <PlanHomeSurface
                        presentation="workspace"
                        payload={{
                            mode: "workspace",
                            planHref: home,
                            planId: "selected",
                            status: "draft",
                            type: "change",
                            title: "Saved Plan",
                            markdown: "---\nstatus: ready_for_work\n---\n# Saved Plan",
                            sessionHref: "",
                            progressApiUrl: progressUrl,
                            draftWorkflowUrl: workflowUrl,
                            packageDocument: { revision: draft.expectedRevision, body: "# Saved Plan", documents: [] },
                            ...initial,
                        }}
                    />,
                ),
            );
            const sidebar = container.querySelector<HTMLElement>('aside[aria-label="Plan workflow"]');
            ok(sidebar);
            await check({
                sidebar,
                requests,
                locations,
                linkNavigations,
                settled: async (response) => {
                    await act(() => progress.resolve(response));
                },
                poll: async (response) => {
                    ok(poll);
                    progress = Promise.withResolvers<Response>();
                    progress.resolve(response);
                    await act(poll);
                },
                button: (label) => {
                    const button = [...sidebar.querySelectorAll("button")].find(
                        (node) => node.textContent?.replace(/ ▾$/, "") === label,
                    );
                    ok(button, label);
                    return button;
                },
                setActionResponse: (response) => {
                    actionResponse = response;
                },
            });
        } finally {
            await act(() => root.unmount());
            await browser.happyDOM.close();
            for (const [name, descriptor] of previous) {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else Reflect.deleteProperty(globalThis, name);
            }
        }
    });
}

test("WS-PLAN-1: Plan home replaces the self-link after progress while Sessions keep Open Plan", async () => {
    await withPlanHome({}, async ({ sidebar, settled, button }) => {
        equal(sidebar.querySelector("a"), null);
        await settled(Response.json(draft));
        equal(sidebar.querySelector("a"), null);
        match(sidebar.textContent!, /Next action · Draft/);
        ok(button("Resume planning"));
        ok(button("Review Plan"));
    });
    await withPlanHome({ status: "verified" }, async ({ sidebar, settled }) => {
        await settled(Response.json({ session: null, plan: { status: "verified" }, overall: { state: "completed" } }));
        equal(sidebar.querySelector('[aria-label="Workflow action"]'), null);
    });
    for (const live of [
        { reviewKind: "plan", reviewHref: reviewUrl, sessionHref: sessionUrl },
        { interactionHref: `${sessionUrl}#interaction-question`, sessionHref: sessionUrl },
    ]) {
        await withPlanHome({}, async ({ sidebar, settled }) => {
            await settled(Response.json({ ...draft, ...live }));
            equal(sidebar.querySelector("a")?.getAttribute("href"), live.reviewHref || live.interactionHref);
            equal(sidebar.querySelector("button"), null);
        });
    }
    await withPlanHome({}, async ({ sidebar, settled }) => {
        await settled(Response.json({ error: "Saved progress could not be read." }, { status: 404 }));
        equal(sidebar.querySelector("a"), null);
        match(sidebar.querySelector('[role="status"]')?.textContent || "", /Reload this page/);
        const { WorkflowSidebar, buildWorkflowPresentation } = await loadReaderIslands();
        const container = globalThis.document.createElement("div");
        const root = createRoot(container);
        try {
            await act(() =>
                root.render(
                    <WorkflowSidebar
                        presentation={buildWorkflowPresentation({ status: "draft", planName: "Saved Plan" })}
                        payload={{ planHref: home }}
                    />,
                ),
            );
            equal(container.querySelector("a")?.getAttribute("href"), home);
            equal(container.querySelector("a")?.textContent, "Open Plan");
        } finally {
            await act(() => root.unmount());
        }
    });
});

test("WS-PLAN-4: child navigation keeps saved order and changes no workflow state", async () => {
    for (const type of ["epic", "sequence"]) {
        await withPlanHome(
            { type, children },
            async ({ sidebar, settled, button, requests, locations, linkNavigations }) => {
                await settled(Response.json(draft));
                await act(() => button("Open a child Plan").click());
                const childLinks = () => [
                    ...sidebar.querySelectorAll<HTMLAnchorElement>('ul[aria-label="Child Plans"] a'),
                ];
                deepEqual(
                    childLinks().map((link) => link.textContent),
                    ["Zebra first", "Ant second"],
                );
                await act(() => button("Cancel").click());
                equal(childLinks().length, 0);
                equal(globalThis.document.activeElement, button("Open a child Plan"));
                equal(locations.length, 0);
                deepEqual(linkNavigations, []);
                await act(() => button("Open a child Plan").click());
                const child = childLinks()[1];
                await act(() => child.click());
                deepEqual(linkNavigations, ["http://workspace.test/projects/project-fixture/plans/a"]);
                equal(requests.filter(({ method }) => method === "POST").length, 0);
            },
        );
    }
    await withPlanHome({}, async ({ sidebar, settled }) => {
        await settled(Response.json(draft));
        equal(
            [...sidebar.querySelectorAll("button")].some((button) => button.textContent?.includes("child")),
            false,
        );
    });
});

test("WS-PLAN-5: draft actions follow returned destinations and explain failures", async () => {
    await withPlanHome({}, async ({ sidebar, settled, button, requests, locations, setActionResponse }) => {
        await settled(Response.json(draft));
        for (const [label, action, result, destination] of [
            ["Resume planning", "resume_planning", { sessionUrl }, sessionUrl],
            ["Review Plan", "review_draft", { reviewUrl }, reviewUrl],
        ] as const) {
            const pending = Promise.withResolvers<Response>();
            setActionResponse(pending.promise);
            const before = requests.length;
            await act(() => {
                button(label).click();
                button(label).click();
            });
            equal(button(label).getAttribute("aria-busy"), "true");
            equal(requests.length, before + 1);
            equal(requests.at(-1)?.path, workflowUrl);
            const { requestId, ...body } = JSON.parse(requests.at(-1)!.body);
            ok(requestId);
            deepEqual(body, { action, expectedRevision: "revision-fixture", planId: "selected" });
            await act(() => pending.resolve(Response.json(result)));
            equal(locations.at(-1), destination);
        }
        setActionResponse(
            Promise.resolve(Response.json({ error: "The draft changed. Refresh the Plan." }, { status: 409 })),
        );
        await act(() => button("Review Plan").click());
        match(sidebar.querySelector('[role="alert"]')?.textContent || "", /draft changed.*Refresh/);
        setActionResponse(Promise.resolve(Response.json({ operationId: "no-destination" })));
        await act(() => button("Resume planning").click());
        match(sidebar.querySelector('[role="alert"]')?.textContent || "", /No working Session or review.*Refresh/);
        equal(locations.length, 2);
    });
});

test("WS-PLAN-5: polling cannot authorize a revision the owner has not opened", async () => {
    await withPlanHome({}, async ({ sidebar, settled, poll, button, requests }) => {
        await settled(Response.json(draft));
        ok(button("Review Plan"));
        await poll(Response.json({ ...draft, expectedRevision: "another-writer-revision" }));
        for (const label of ["Resume planning", "Review Plan"]) {
            const action = [...sidebar.querySelectorAll("button")].find((node) => node.textContent === label);
            await act(() => action?.click());
        }
        equal(
            requests.some(({ method }) => method === "POST"),
            false,
        );
        match(sidebar.textContent || "", /saved draft changed.*Reload/i);
    });
});
