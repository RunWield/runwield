import { test } from "node:test";
import { qualifyManagedStoreActivation } from "./managed-store-activation-fixture.ts";

test("managed local Git publication applies live Recorder preferences to a historical retained attempt", () =>
    qualifyManagedStoreActivation(false, false, false, "automatic"));

test("managed historical Git delivery with automatic recording disabled accepts one explicit Recorder run across retries", () =>
    qualifyManagedStoreActivation(false, false, false, "explicit"));
