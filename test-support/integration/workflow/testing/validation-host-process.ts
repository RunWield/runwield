import { mock } from "bun:test";
import process from "node:process";
import { denyNetwork } from "../../../../src/testing/deny-network.ts";

/** A fresh, network-denied host invocation used by the integration journey. */
denyNetwork();
let sessionSdkLoaded = false;
mock.module("@earendil-works/pi-coding-agent", () => {
    sessionSdkLoaded = true;
    throw new Error("Saved host validation loaded the Session SDK");
});

const { runHostValidation } = await import("./run-host-validation.ts");
const args: Parameters<typeof runHostValidation>[0] = JSON.parse(process.argv.slice(2)[0]);
const result = await runHostValidation(args);
if (sessionSdkLoaded) throw new Error("Saved host validation loaded the Session SDK");
console.log("HOST_RESULT=" + JSON.stringify(result));
