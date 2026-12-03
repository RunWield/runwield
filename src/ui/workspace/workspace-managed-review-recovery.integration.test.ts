import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { seedHistoricalReviewInput } from "../../shared/testing/plan-state-fixture.ts";
import { captureForegroundProcess } from "@runwield/resources/process";
import { getHomeDir } from "../../constants.ts";
import { composedRemoteFixture } from "../../shared/remote/composed-store-fixture.ts";
import type { ProjectStoreBinding, ProjectStoreReply, ProjectStoreRequest } from "@runwield/plans/project-store-wire";
import { makeManagedSessionFixture } from "../../testing/managed-session-fixture.ts";
import { withProcessGlobalTestLock } from "../../testing/process-global-lock.ts";

for (const scenario of [
    "individual",
    "committed sequence",
    "uncommitted sequence",
    "legacy bookkeeping",
    "legacy meaningful",
] as const)
    test(
        scenario === "legacy bookkeeping"
            ? "Workspace accepts an old review tab after controller bookkeeping and a reload"
            : scenario === "legacy meaningful"
              ? "Workspace requires a refresh after the Plan shown in an old review tab changes"
              : scenario === "uncommitted sequence"
                ? "Workspace leaves the Sequence open when an older Session peer cannot save approvals"
                : `Workspace retries the ${scenario} review answer after the simulated Session peer disconnects`,
        async () => {
            await withProcessGlobalTestLock(async () => {
                const legacy = scenario === "legacy bookkeeping" || scenario === "legacy meaningful";
                const individual = scenario === "individual" || legacy;
                const remote = await composedRemoteFixture();
                let historicalCapture:
                    | {
                          binding: ProjectStoreBinding;
                          command: Extract<ProjectStoreRequest["command"], { kind: "capture-review" }>;
                      }
                    | undefined;
                const outgoing: string[] = [];
                const reconnected: string[] = [];
                let rejectFirstLookup = scenario === "individual";
                const proxy = (requests: string[], loseReviewReply: boolean) =>
                    Bun.serve({
                        port: 0,
                        hostname: "127.0.0.1",
                        async fetch(request) {
                            const path = new URL(request.url).pathname;
                            if (path === "/fixture-review-update") {
                                assert(historicalCapture);
                                const { binding, command } = historicalCapture;
                                const mutation: ProjectStoreRequest["command"] = {
                                    planId: command.planId,
                                    expectedRevision: command.expectedRevision,
                                    operationId: randomUUID(),
                                    ...(scenario === "legacy bookkeeping"
                                        ? { kind: "record-event", event: "review_feedback" }
                                        : { kind: "save-prose", body: "# Edited while the old tab was open\n" }),
                                };
                                return await fetch(new URL("/project-store", remote.endpoint), {
                                    method: "POST",
                                    headers: { ...remote.headers, "content-type": "application/json" },
                                    body: JSON.stringify({ binding, command: mutation }),
                                });
                            }
                            const upstream = new Request(new URL(path, remote.endpoint), request);
                            if (path !== "/project-store") {
                                requests.push(path);
                                return await fetch(upstream);
                            }
                            const { binding, command }: ProjectStoreRequest = await request.clone().json();
                            requests.push(command.kind);
                            if (!loseReviewReply && command.kind === "resume-review-decision" && rejectFirstLookup) {
                                rejectFirstLookup = false;
                                return new Response(null, { status: 503 });
                            }
                            const response = await fetch(upstream);
                            if (legacy && !historicalCapture && command.kind === "capture-review" && response.ok) {
                                const reply: ProjectStoreReply = await response.clone().json();
                                assert("reviewInput" in reply.result);
                                const [input] = reply.result.reviewInput.inputs;
                                assert(input);
                                await seedHistoricalReviewInput(getHomeDir(), input);
                                historicalCapture = { binding, command };
                            }
                            if (loseReviewReply && !legacy && command.kind === "review-decision" && response.ok) {
                                await response.arrayBuffer();
                                return new Response(null, { status: 503 });
                            }
                            return response;
                        },
                    });
                const first = proxy(outgoing, true);
                const second = proxy(reconnected, false);
                const fixture = await makeManagedSessionFixture({ home: getHomeDir(), projectRoot: remote.root });
                try {
                    const sessionBefore = await fixture.readCanonicalFacts();
                    const planName = individual ? "repeatable" : "sequence";
                    if (individual) await remote.run("managed-author");
                    else {
                        const admission = await fetch(remote.endpoint + "/project-store/admit", {
                            method: "POST",
                            headers: remote.headers,
                        });
                        assert.equal(admission.status, 200);
                        const binding: ProjectStoreBinding = await admission.json();
                        const create = async (
                            input: Extract<ProjectStoreRequest["command"], { kind: "create-plan" }>["input"],
                        ) => {
                            const response = await fetch(remote.endpoint + "/project-store", {
                                method: "POST",
                                headers: { ...remote.headers, "content-type": "application/json" },
                                body: JSON.stringify({
                                    binding,
                                    command: { kind: "create-plan", operationId: randomUUID(), input },
                                }),
                            });
                            assert.equal(response.status, 200, await response.text());
                        };
                        await create({
                            planName,
                            contextMarkdown: "# Sequence\n",
                            definition: { classification: "PROJECT", type: "sequence" },
                        });
                        await create({
                            planName: `${planName}/child`,
                            parentPlan: planName,
                            contextMarkdown: "# Child\n",
                            definition: {
                                classification: "PLANNED_CHANGE",
                                order: 1,
                                executionAgent: "engineer",
                                collaborationRecommendation: "pair",
                            },
                        });
                    }
                    // Managed routing is process-wide, so the Workspace caller runs separately from the laptop owner.
                    const result = await captureForegroundProcess(process.execPath, {
                        cwd: remote.root,
                        args: [
                            new URL("./testing/managed-review-recovery-process.ts", import.meta.url).pathname,
                            JSON.stringify({
                                ...remote.input,
                                planName,
                                scenario,
                                dbPath: fixture.dbPath,
                                sessionBaseDir: join(fixture.home, ".wld", "sessions"),
                                projectId: fixture.project.projectId,
                                runwieldSessionId: fixture.session.runwieldSessionId,
                                connection: { ...remote.input.connection, port: first.port },
                                reconnectPort: second.port,
                            }),
                        ],
                    });
                    assert.equal(
                        result.code,
                        0,
                        JSON.stringify({ outgoing, reconnected }) + new TextDecoder().decode(result.stderr),
                    );
                    const sessionAfter = await fixture.readCanonicalFacts();
                    assert.equal(sessionAfter.activation.activation?.state, "idle");
                    assert.deepEqual(sessionAfter.activation.generation, sessionBefore.activation.generation);
                    assert.deepEqual(sessionAfter.currentSegment, sessionBefore.currentSegment);
                    assert.deepEqual(sessionAfter.transcriptEvidence, sessionBefore.transcriptEvidence);
                    if (legacy) {
                        assert.equal(outgoing.filter((kind) => kind === "check-review-source").length, 1);
                        assert.equal(outgoing.filter((kind) => kind === "review-decision").length, 1);
                        return;
                    }
                    assert.deepEqual(
                        outgoing.filter((kind) => kind === "review-decision" || kind === "sequence-decision"),
                        {
                            individual: ["review-decision"],
                            "committed sequence": ["sequence-decision"],
                            "uncommitted sequence": [],
                        }[scenario],
                    );
                    assert.equal(outgoing.filter((kind) => kind === "lookup-review-decision").length, 0);
                    if (scenario === "uncommitted sequence") {
                        assert.deepEqual(reconnected, []);
                    } else {
                        assert.equal(reconnected.filter((kind) => kind === "resume-review-decision").length, 2);
                        assert(
                            reconnected.every((kind) =>
                                ["/project-store/inspect", "resume-review-decision", "resolve-plan"].includes(kind),
                            ),
                        );
                    }
                } finally {
                    first.stop(true);
                    second.stop(true);
                    await fixture.cleanup();
                    await remote.cleanup();
                }
            });
        },
        { timeout: 30_000 },
    );
