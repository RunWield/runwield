import { test } from "node:test";
import assert from "node:assert/strict";
import { openPlanStore } from "@runwield/plan-store";
import { projects } from "@runwield/projects";
import { git } from "../../../../test-support/git-test-fixture.ts";
import { attachedValidationFixture } from "./validation-test-fixture.ts";
import { toDelivery } from "./delivery-test-fixture.ts";

for (const nonGit of [false, true]) {
    test(`Attached records delivery ${nonGit ? "in place" : "to the landing branch"} exactly once`, async () => {
        const fixture = await attachedValidationFixture({ nonGit, attrs: { humanReviewMode: "none" } });
        try {
            const { workRecords, plans } = openPlanStore(await projects.open(fixture.root));
            const result = await toDelivery(fixture);
            const action = result.workflow.nextAction;
            assert.equal(action.kind, "recorder", JSON.stringify(result));
            const pending = await fixture.plan();
            assert.equal(pending.state.validation.status, "passed");
            assert.equal((await workRecords.list()).length, 0);
            if (nonGit) {
                assert.equal(pending.state.status, "reviewed");
                assert.equal(pending.state.publication.status, "pending");
            }
            const invalid = await fixture.call("work_record_completed", result.workflow, {
                actionId: action.actionId,
                title: "",
                summary: "",
            });
            assert(!invalid.ok);
            const afterInvalid = await fixture.status();
            assert.equal(afterInvalid.nextAction.kind, "recorder");
            assert.equal((await workRecords.list()).length, 0);
            if (nonGit) assert.equal((await fixture.plan()).state.status, "reviewed");
            const response = {
                actionId: afterInvalid.nextAction.actionId,
                title: "Value implemented",
                summary: "The implementation exports the new value.",
            };
            const completed = await fixture.call("work_record_completed", afterInvalid, response, "accepted-record");
            assert(completed.ok, JSON.stringify(completed));
            assert.equal(completed.workflow.closure?.reason, "delivered");
            assert.equal(completed.workflow.closure?.completionMode, nonGit ? "in_place" : "publication");
            const finished = await fixture.plan();
            assert.equal(finished.state.status, "verified");
            const [record] = await workRecords.list();
            assert(record);
            assert.deepEqual(record.planIds, [fixture.planId]);
            assert.match(record.body, /exports the new value/);
            assert.deepEqual(
                await fixture.call("work_record_completed", afterInvalid, response, "accepted-record"),
                completed,
            );
            assert.equal((await workRecords.list()).length, 1);
            assert.equal((await fixture.status()).nextAction.kind, "delivered");
            if (!nonGit) {
                const publication = finished.state.publication;
                assert.equal(publication.status, "published");
                assert.equal(
                    await git(fixture.root, [
                        "merge-base",
                        "--is-ancestor",
                        publication.commit,
                        publication.landingBranch,
                    ]),
                    "",
                );
            }
            const writer = await plans.lock(fixture.planId, "follow-up");
            await plans.unlock(writer);
        } finally {
            await fixture.close();
        }
    });
}
