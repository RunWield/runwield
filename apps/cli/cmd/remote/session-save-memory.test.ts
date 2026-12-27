import { test } from "node:test";
import { assertEquals } from "../../../../test-support/assertions.ts";
import { makeSaveChannelFixture } from "./testing/session-channel-fixture.ts";
import { verificationClient } from "./testing/session-save-verification-fixture.ts";

for (const mode of ["oversized", "allocation-fault"] as const) {
    test(`remote ${mode} refuses memory use and leaves the operation sticky`, async () => {
        const f = await makeSaveChannelFixture();
        const child = verificationClient(f, f.baseUrl, { mode });
        try {
            assertEquals(await child.result(), {
                failed: true,
                allocationAttempted: mode === "allocation-fault",
                readStopped: true,
                writeStopped: true,
                inspectStopped: true,
            });
            assertEquals(f.read(), f.initial);
            await f.initialChannel.close();
            const fresh = await f.begin();
            assertEquals((await fresh.send("hydrate", 0)).contents, f.initial);
        } finally {
            await child.close();
            await f.close();
        }
    });
}
