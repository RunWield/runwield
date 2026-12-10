import { withPackageWorkflow } from "@runwield/plans/project-workflow-access";
import { type ProjectIdentity } from "@runwield/projects";
import { mock } from "bun:test";
import { existsSync } from "node:fs";
import * as resourceFiles from "@runwield/resources/fs";
interface ReviewContender {
    identity: ProjectIdentity;
    barrier: string;
}

const request: ReviewContender = JSON.parse(process.argv[2]);
const open = resourceFiles.openNativeFileLock;
let enteringReview = false;
mock.module("@runwield/resources/fs", () => ({
    ...resourceFiles,
    openNativeFileLock: (path: string, create?: boolean | "exclusive") => {
        const lock = open(path, create);
        return {
            ...lock,
            async lock(exclusive = false) {
                if (lock.tryLockSync(exclusive)) return;
                if (enteringReview) console.log("waiting for lock");
                await lock.lock(exclusive);
            },
        };
    },
}));
const { runPackagePlanReviewDecisionTransition } = await import("@runwield/plans/testing/checkout-transitions");
const result = await withPackageWorkflow(
    request.identity.checkoutRoot,
    { identity: request.identity, planId: "plan-one", expectedRevision: 1 },
    async () => {
        console.log("ready");
        while (!existsSync(request.barrier!)) await new Promise((resolve) => setTimeout(resolve, 5));
        enteringReview = true;
        return await runPackagePlanReviewDecisionTransition({
            projectRoot: request.identity.checkoutRoot,
            planName: "one",
            approved: true,
            decide: () => Promise.resolve("second"),
        });
    },
);
console.log(JSON.stringify({ result }));
