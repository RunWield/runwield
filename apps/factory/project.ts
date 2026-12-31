import { createHash } from "node:crypto";
import { openOwnerCoordinationStore } from "@runwield/owner-coordination";
import { getCwd } from "@runwield/resources/home";
import { projects, type ProjectId } from "@runwield/projects";
import { resolve } from "node:path";

const legacyProjectBindingId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function projectBindingName(id: ProjectId): string {
    // Keep names for previously provisioned lowercase UUIDs. Hash other IDs into a DNS-safe name.
    const key = legacyProjectBindingId.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 40);
    return `factory-project-${key}`;
}

/** Deliberate provisioning uses the same checkout admission as Workspace. */
export function registerFactoryProject(root: string): ProjectId {
    const owner = openOwnerCoordinationStore();
    try {
        const { projectId } = owner.projects.register({ root: resolve(getCwd(), root) });
        const registeredRoot = owner.projects.requireActiveRoot(projectId);
        const checkout = projects.identify(root);
        if (checkout.id !== projectId || checkout.root !== registeredRoot) {
            throw new Error("The Factory checkout does not match its registered Project.");
        }
        return projectId;
    } finally {
        owner.close();
    }
}

export async function deployedFactoryProject(namespace: string, root: string): Promise<ProjectId> {
    const { id, root: projectRoot } = projects.identify(root);
    if (!id) throw new Error("Select the checkout of a registered Factory Project.");
    const owner = openOwnerCoordinationStore();
    try {
        if (owner.projects.requireActiveRoot(id) !== projectRoot) {
            throw new Error("The Factory checkout does not match its registered Project.");
        }
    } finally {
        owner.close();
    }
    const child = Bun.spawn(
        [
            "kubectl",
            "-n",
            namespace,
            "get",
            "configmap",
            projectBindingName(id),
            "-o",
            'jsonpath={.immutable}{" "}{.data.projectId}',
        ],
        {
            stdout: "pipe",
            stderr: "inherit",
        },
    );
    const output = await new Response(child.stdout).text();
    if ((await child.exited) !== 0 || output !== `true ${id}`) {
        throw new Error("Factory Project binding is missing, mutable, or bound to a different Project.");
    }
    return id;
}

async function main(): Promise<void> {
    const namespace = process.env.FACTORY_NAMESPACE || "runwield-personal";
    const root = process.env.FACTORY_PROJECT_ROOT || getCwd();
    if (process.argv[2] === "--print-id") {
        console.log(await deployedFactoryProject(namespace, root));
        return;
    }
    const projectId = registerFactoryProject(root);
    const manifest = {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: projectBindingName(projectId), namespace },
        immutable: true,
        data: { projectId },
    };
    const child = Bun.spawn(["kubectl", "apply", "--server-side", "--field-manager=runwield-factory", "-f", "-"], {
        stdin: new Blob([JSON.stringify(manifest)]),
        stdout: "inherit",
        stderr: "inherit",
    });
    if (await child.exited) throw new Error("Could not provision the registered Factory Project.");
    console.log(`Factory Project ${projectId} in ${namespace}`);
}

if (import.meta.main) await main();
