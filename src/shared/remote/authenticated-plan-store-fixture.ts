import { equal } from "node:assert/strict";
import type { HomeProjectOwner } from "@runwield/projects";
import { ProjectStoreClient } from "@runwield/plans/project-store-wire";
import { authenticatedProjectStoreRequest } from "./project-store-request.ts";
import { startRemoteControlService } from "./control.ts";
/** Connect through the authenticated control service and maintain its health messages. */
export async function connectOwner(owner: HomeProjectOwner) {
    const build = { buildId: "a".repeat(64), protocol: 1 };
    const control = startRemoteControlService(build);
    const binding = control.registerProjectStore(owner);
    const endpoint = `http://127.0.0.1:${control.port}`;
    const headers = { Authorization: `Bearer ${control.credential}` };
    try {
        for (const action of ["handshake", "readiness"]) {
            const response = await fetch(`${endpoint}/${action}`, {
                method: "POST",
                headers,
                body: action === "handshake" ? JSON.stringify(build) : undefined,
            });
            equal(response.status, 200);
            await response.text();
        }
    } catch (error) {
        await control.close();
        throw error;
    }
    const health = setInterval(() => {
        void fetch(`${endpoint}/health`, { method: "POST", headers })
            .then((response) => response.text())
            .catch(() => {});
    }, 1000);
    return {
        client: new ProjectStoreClient(authenticatedProjectStoreRequest(endpoint, control.credential), binding),
        async close() {
            clearInterval(health);
            await control.close();
        },
    };
}
