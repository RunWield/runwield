import { Type } from "typebox";

export const readPlanDefinition = {
    name: "read_plan",
    label: "Read Plan",
    exposure: "direct",
    description:
        "Read a saved Plan by stable ID without editing or opening review. Returns the Markdown body, exact body hash, type, status, parent, and dependency states. Epics and Sequences include their children with status and order.",
    parameters: Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
} as const;
