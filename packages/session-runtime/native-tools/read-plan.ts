import { defineTool } from "@earendil-works/pi-coding-agent";
import { openPlanStore, planTitle } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { toolRegistry } from "@runwield/tools";

const { definition } = toolRegistry.get("read_plan");

export function createReadPlanTool(cwd: string) {
    return defineTool({
        ...definition,
        async execute(_callId, { id }) {
            const project = projects.inspect(cwd);
            if (!project) throw new Error("No saved Project for this folder.");
            const { plans } = openPlanStore(project);
            const plan = await plans.readSavedById(id);
            const details = {
                ...(await plans.readContext(plan)),
                body: plan.body,
                planTitle: planTitle(plan.body, plan.name),
            };
            const dependencies = details.dependencies.map(
                ({ id, name, status }) => `${name ? `${name} ` : ""}${id} (${status ?? "missing"})`,
            );
            const productLines: string[] = [];
            if (plan.productOrigin || plan.product) {
                if (plan.product?.origin === "product") {
                    productLines.push(`Product Phase: ${plan.product.phase}`);
                    if (plan.product.destination) {
                        productLines.push(`Technical Destination: ${plan.product.destination}`);
                    }
                    if (plan.product.currentAcceptedRevisionId) {
                        productLines.push(`Accepted Product Revision: ${plan.product.currentAcceptedRevisionId}`);
                    }
                } else {
                    productLines.push("Product Phase: invalid");
                }
            }
            if (details.parent) {
                const parent = await plans.readSavedById(details.parent.id).catch(() => null);
                if (parent?.product?.currentAcceptedRevisionId) {
                    productLines.push(
                        `Parent Product Acceptance: ${parent.id}@${parent.product.currentAcceptedRevisionId}`,
                    );
                }
            }
            const children = details.children.map(
                ({ id, title, status }, index) => `  ${index + 1}. ${title} (${id}) — ${status ?? "unknown"}`,
            );
            const text = [
                "Current Plan Store metadata:",
                `Saved ID: ${details.id}`,
                `Name: ${details.name}`,
                `Status: ${details.status}`,
                `Type: ${details.type}`,
                `Placement: ${plan.archived ? "archived" : "active"}`,
                `Hash: ${details.hash}`,
                `Parent: ${details.parent ? `${details.parent.title} (${details.parent.id})` : "none"}`,
                ...productLines,
                `Dependencies: ${dependencies.join(", ") || "none"}`,
                ...(details.type === "plan" ? [] : children.length ? ["Children:", ...children] : ["Children: none"]),
                "",
                "Saved Markdown body (verbatim):",
                plan.body,
            ].join("\n");
            return { content: [{ type: "text", text }], details };
        },
    });
}
