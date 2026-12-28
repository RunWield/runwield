import type { DesktopWorkflowClient } from "../../workspace/client/workflow-client.ts";
import type { DesktopPlanClient } from "../../workspace/client/plan-client.ts";
import type { DesktopWorkbenchClient } from "../../workspace/client/desktop-workbench.ts";
import { createRoot } from "react-dom/client";
import { ProjectWorkbench } from "./ProjectWorkbench.tsx";
import type { DesktopProjectClient } from "../../workspace/client/project-client.ts";
import type { WorkspaceSessionClient } from "../../workspace/client/session-client.ts";
import "virtual:runwield-theme.css";
import "@runwield/design-system/fonts.css";
import "@runwield/design-system/tokens.css";
import "@runwield/design-system/components.css";
import "@runwield/browser-review/workspace-styles/navigation.css";
import "@runwield/browser-review/workspace-styles/session-layout.css";
import "@runwield/browser-review/workspace-styles/owner-pages.css";
import "@runwield/browser-review/workspace-styles/settings.css";
import "@runwield/browser-review/workspace-styles/session-timeline.css";

interface DesktopGlobals {
    runwieldWorkbench: DesktopWorkbenchClient;
    runwieldProjects: DesktopProjectClient;
    runwieldPlans: DesktopPlanClient;
    runwieldWorkflow: DesktopWorkflowClient;
    runwieldSession: WorkspaceSessionClient;
    runwieldLinks: { open(href: string): Promise<void> };
}
const desktop = globalThis as typeof globalThis & DesktopGlobals;
const root = document.getElementById("root");
if (!root) throw new Error("Missing application root.");
const navigation = await desktop.runwieldWorkbench.read();
createRoot(root).render(
    <ProjectWorkbench
        sessions={desktop.runwieldSession}
        projects={desktop.runwieldProjects}
        plans={desktop.runwieldPlans}
        workflow={desktop.runwieldWorkflow}
        workbench={desktop.runwieldWorkbench}
        initialNavigation={navigation}
    />,
);
document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("a") : null;
    if (!target) return;
    event.preventDefault();
    if (event.isTrusted && event.button === 0 && /^https?:$/.test(target.protocol))
        void desktop.runwieldLinks.open(target.href).catch((error: Error) => console.error(error.message));
});
