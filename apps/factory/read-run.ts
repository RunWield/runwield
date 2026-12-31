import type { FactoryRouterRequest, FactoryRouterResponse } from "@runwield/session-runtime/factory";

type FactoryRunSpec = Pick<FactoryRouterRequest, "projectId" | "input" | "publication">;

interface FactoryRunStatus {
    phase?: string;
    executionName?: string;
    result?: FactoryRouterResponse;
}

export interface FactoryRun {
    metadata: { name: string; uid: string };
    spec: FactoryRunSpec;
    status?: FactoryRunStatus;
}

type Kubectl = (args: string[], input?: string, allowFailure?: boolean) => Promise<string>;

export function readFactoryRun(kubectl: Kubectl, name: string): Promise<FactoryRun>;
export function readFactoryRun(kubectl: Kubectl, name: string, allowFailure: true): Promise<FactoryRun | undefined>;
export async function readFactoryRun(
    kubectl: Kubectl,
    name: string,
    allowFailure = false,
): Promise<FactoryRun | undefined> {
    const text = await kubectl(["get", "factoryrun", name, "-o", "json"], undefined, allowFailure);
    return allowFailure && !text ? undefined : (JSON.parse(text) ?? undefined);
}

export function factoryWorkerPodSelector(run: FactoryRun): string {
    const name = run.status?.executionName ?? `router-${run.metadata.uid}`;
    return `batch.kubernetes.io/job-name=${name}`;
}
