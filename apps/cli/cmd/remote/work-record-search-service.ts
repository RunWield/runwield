import { openPlanStore } from "@runwield/plan-store";
import { isProjectId, projects } from "@runwield/projects";
import {
    resolveRemoteProjectIdentity,
    type RemoteProjectIdentity,
    type RemoteProjectIdentityTarget,
} from "./project-identity.ts";

interface SearchRequest {
    requestId: string;
    projectId: string;
    query: string;
    all: boolean;
}

const MAX_BODY_BYTES = 64 * 1024;

async function readRequest(request: Request): Promise<SearchRequest> {
    const reader = request.body?.getReader();
    if (!reader) throw new Error("Missing Work Record search request.");
    const bytes = new Uint8Array(MAX_BODY_BYTES);
    let size = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.length > bytes.length) {
            await reader.cancel();
            throw new Error("Work Record search request is too large.");
        }
        bytes.set(value, size);
        size += value.length;
    }
    const input: SearchRequest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    if (
        !input ||
        Object.keys(input).sort().join(",") !== "all,projectId,query,requestId" ||
        typeof input.requestId !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(input.requestId) ||
        typeof input.projectId !== "string" ||
        !isProjectId(input.projectId) ||
        typeof input.query !== "string" ||
        !input.query.trim() ||
        input.query.includes("\0") ||
        typeof input.all !== "boolean"
    )
        throw new Error("Invalid Work Record search request.");
    return input;
}

/** The control service authenticates the connection before passing requests here. */
export function createLaptopWorkRecordSearchService(
    target: RemoteProjectIdentityTarget | undefined,
    signal: AbortSignal,
) {
    let verifiedProject: RemoteProjectIdentity | undefined;
    let pendingProject: Promise<RemoteProjectIdentity | null> | undefined;
    function resolveProject(): Promise<RemoteProjectIdentity | null> {
        if (verifiedProject) return Promise.resolve(verifiedProject);
        if (!target) return Promise.resolve(null);
        return (pendingProject ??= resolveRemoteProjectIdentity(target, signal)
            .then((verified) => {
                if (verified) verifiedProject = verified;
                return verified;
            })
            .finally(() => {
                pendingProject = undefined;
            }));
    }
    async function handle(request: Request): Promise<Response> {
        if (request.method !== "POST") return new Response(null, { status: 405 });
        let input: SearchRequest;
        try {
            input = await readRequest(request);
        } catch {
            return new Response(null, { status: 400 });
        }
        const { requestId, projectId, query, all } = input;
        if (signal.aborted) return new Response(null, { status: 403 });
        try {
            const identity = await resolveProject();
            if (signal.aborted) return new Response(null, { status: 403 });
            if (!identity) return new Response("Project admission required", { status: 409 });
            if (projectId !== identity.projectId) return new Response(null, { status: 403 });
            const project = await projects.byId(projectId);
            if (!project) return new Response(null, { status: 404 });
            const records = await openPlanStore(project).workRecords.search(query, all, signal);
            if (signal.aborted) return new Response(null, { status: 403 });
            return Response.json({ requestId, recordIds: records.map(({ id }) => id) });
        } catch (error) {
            if (signal.aborted) return new Response(null, { status: 403 });
            return Response.json(
                { requestId, error: error instanceof Error ? error.message : String(error) },
                { status: 503 },
            );
        }
    }
    return { handle, resolveProject };
}
