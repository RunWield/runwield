import { test } from "node:test";
import { recoverDelivery } from "./delivery-recovery-test-fixture.ts";

for (const [point, timing] of [
    ["target_published", "after"],
    ["delivered_record", "before"],
    ["delivered_record", "after"],
] as const) {
    test(`fresh Attached process recovers ${timing} ${point} without repeating accepted work`, async () => {
        await recoverDelivery(point, timing);
    });
}
