import { Type } from "typebox";

export const readPlanDefinition = {
    name: "read_plan",
    label: "Read Plan",
    exposure: "model-only",
    description:
        "Read a saved Plan by stable ID. Returns the Markdown body, exact body hash, status, parent and dependency states without editing or opening review.",
    parameters: Type.Object({ id: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
} as const;
