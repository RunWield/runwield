/** Antigravity preferences are dispatch hints, never Core model settings or workflow authority. */
import { join } from "node:path";
import { getCustomSetting, getSettingsDir } from "@runwield/pi-ai/settings";
import {
    ATTACHED_HOST_ROLES,
    type AntigravityRoleDispatch,
    type AttachedHostRole,
    type AttachedJsonObject,
    type AttachedJsonValue,
} from "@runwield/workflow/attached-operations";

interface AntigravityRolePreferences {
    model?: string;
}
type AntigravityRoles = Partial<Record<AttachedHostRole, AntigravityRolePreferences>>;

function readObject(value: AttachedJsonValue | undefined, path: string): AttachedJsonObject {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${path}: expected an object.`);
    }
    return value;
}

function readRoles(value: AttachedJsonValue | undefined): AntigravityRoles {
    const connect = readObject(value, "connect");
    const antigravity = readObject(connect.antigravity, "connect.antigravity");
    for (const key of Object.keys(antigravity)) {
        if (key !== "roles") throw new Error(`connect.antigravity.${key}: unsupported field. Use roles.`);
    }
    const roles = readObject(antigravity.roles, "connect.antigravity.roles");
    const result: AntigravityRoles = {};
    for (const name of Object.keys(roles)) {
        if (!ATTACHED_HOST_ROLES.some((role) => role === name)) {
            throw new Error(
                `connect.antigravity.roles.${name}: unsupported role. Use ${ATTACHED_HOST_ROLES.join(", ")}.`,
            );
        }
    }
    for (const role of ATTACHED_HOST_ROLES) {
        const fields = readObject(roles[role], `connect.antigravity.roles.${role}`);
        const preferences: AntigravityRolePreferences = {};
        for (const [field, fieldValue] of Object.entries(fields)) {
            const path = `connect.antigravity.roles.${role}.${field}`;
            if (field !== "model") {
                throw new Error(`${path}: unsupported field. Use model.`);
            }
            if (typeof fieldValue !== "string" || !fieldValue.trim() || fieldValue !== fieldValue.trim()) {
                throw new Error(
                    `${path}: use a nonempty Antigravity-native model string without surrounding whitespace, or "inherit".`,
                );
            }
            preferences.model = fieldValue;
        }
        result[role] = preferences;
    }
    return result;
}

/** Re-read both scopes for each dispatch. Explicit inheritance stops lookup. */
export function resolveAntigravityRoleSettings(projectRoot: string, role: AttachedHostRole): AntigravityRoleDispatch {
    const scopes: Partial<Record<"global" | "project", AntigravityRoles>> = {};
    const diagnostics: string[] = [];
    for (const scope of ["global", "project"] as const) {
        try {
            scopes[scope] = readRoles(getCustomSetting("connect", scope, projectRoot, { strict: true }));
        } catch (error) {
            diagnostics.push(
                `${join(getSettingsDir(scope, projectRoot), "settings.json")}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    if (diagnostics.length) return { host: "antigravity", role, status: "invalid", diagnostics };
    return {
        host: "antigravity",
        role,
        status: "ready",
        model: scopes.project?.[role]?.model ?? scopes.global?.[role]?.model ?? "inherit",
    };
}
