import test from "node:test";
import assert from "node:assert/strict";

import {
  createJournalGatewayV3,
} from "../src/services/fabricJournalGatewayFactoryV3.js";

test("default journal Gateway factory fails closed", async () => {
  await assert.rejects(
    createJournalGatewayV3(),
    error => {
      assert.equal(
        error.message,
        "M17_STAGING_GATEWAY_DISABLED"
      );
      return true;
    }
  );
});

test("disabled runtime rejects regardless of arguments", async () => {
  await assert.rejects(
    createJournalGatewayV3({
      referralId: "REF-SYNTH-056A",
    }),
    /M17_STAGING_GATEWAY_DISABLED/
  );
});
