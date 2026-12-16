import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { versions } from "node:process";
import { mkdir as fsMkdir, stat as fsStat, writeFile as fsWriteFile } from "node:fs/promises";
import { test } from "node:test";
import { assertEquals, assertStringIncludes } from "../../test-support/assertions.ts";
import { makeManagedSessionFixture } from "../../test-support/integration/session-runtime/testing/managed-session-fixture.ts";
import { createOwnerWorkspaceApp } from "./server.ts";
import { loadOwnerSessionArtifact } from "./server/astro-owner-data.ts";

for (const kind of ["plan", "prd", "adr", "work-record", "epic-artifact", "report"] as const) {
    test(`registered ${kind} artifacts share the reader and reject unrelated Sessions`, async () => {
        const fixture = await makeManagedSessionFixture();
        const store = fixture.openStore();
        const app = createOwnerWorkspaceApp({ mode: "owner", publicOrigin: "http://127.0.0.1:8787", store });
        try {
            const body = "# Saved Plan\n\nArtifact route regression.\n";
            const { plans, workRecords } = openPlanStore(await projects.open(fixture.projectRoot));
            let path = "artifact.md";
            if (kind === "plan") {
                const plan = await plans.write({ name: "saved-plan", body });
                path = `plans/${plan.id}`;
                await fsMkdir(`${fixture.projectRoot}/docs/plans`, { recursive: true });
                await fsWriteFile(`${fixture.projectRoot}/docs/plans/${plan.name}.md`, "# Stale checkout copy\n");
            } else if (kind === "work-record") {
                const record = await workRecords.write({ name: "saved-record", body });
                path = `work-records/${record.id}`;
            } else {
                await fsWriteFile(`${fixture.projectRoot}/artifact.md`, body);
            }
            const proof = store.acquireSessionActivation({
                runwieldSessionId: fixture.session.runwieldSessionId,
                projectId: fixture.project.projectId,
                ownerInstanceId: "artifact-test",
                ownerProcessKind: "test",
                operationId: "artifact-test-op",
                expectedGeneration: 0,
            });
            const artifact = store.registerSessionArtifact(proof, {
                kind,
                path,
                title: "Saved Plan",
                registeredBy: "Planner",
            });
            store.releaseUnchangedActivation(proof);
            const pairing = store.createPairingRequest();
            store.approvePairingRequest(pairing.code);
            const device = store.claimPairingRequest(pairing.proof);
            const headers = { cookie: `rw_owner_device=${encodeURIComponent(device.credential)}` };
            const sessionPath = `/projects/${fixture.project.projectId}/sessions/${fixture.session.runwieldSessionId}`;
            const response = await app.handler()(
                new Request(`http://127.0.0.1:8787${sessionPath}/artifacts/${artifact.artifactId}`, { headers }),
            );
            // Without an Astro build the route must report the build requirement, never a missing route.
            assertEquals([200, 503].includes(response.status), true);
            const built = await fsStat(
                new URL(`../../dist/${versions.bun ? "workspace-bun" : "workspace"}/server/entry.mjs`, import.meta.url),
            )
                .then(() => true)
                .catch(() => false);
            if (built) assertEquals(response.status, 200);
            const html = await response.text();
            if (response.status === 200) {
                // The loader must be visible server HTML, not only an inert hydration template.
                const readerStart = html.indexOf('component-export="ArtifactReadSurface"');
                const fallbackTemplate = html.indexOf('<template data-astro-template="fallback"', readerStart);
                const visibleReader = html.slice(readerStart, fallbackTemplate);
                assertStringIncludes(visibleReader, 'aria-label="Loading artifact"');
                assertStringIncludes(visibleReader, 'class="rw-thinking-glyph"');
                assertStringIncludes(html, "Saved Plan");
                assertStringIncludes(html, "Artifact route regression.");
                assertStringIncludes(html, sessionPath);
                assertStringIncludes(html, "data-astro-review-shell");
                assertEquals(html.includes("data-workspace-sidebar"), false);
            } else assertStringIncludes(html, "Workspace build unavailable");
            const wrongSession = await app.handler()(
                new Request(
                    `http://127.0.0.1:8787/projects/${fixture.project.projectId}/sessions/missing/artifacts/${artifact.artifactId}`,
                    { headers },
                ),
            );
            assertEquals(wrongSession.status, 404);
            const resolved = await loadOwnerSessionArtifact(
                fixture.project.projectId,
                fixture.session.runwieldSessionId,
                artifact.artifactId,
            );
            assertEquals(resolved.markdown, body);
            assertEquals(html.includes("Stale checkout copy"), false);
        } finally {
            await app.close();
            store.close();
            await fixture.cleanup();
        }
    });
}
