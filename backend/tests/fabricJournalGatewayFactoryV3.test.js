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
        "M15_GATEWAY_NOT_CONFIGURED"
      );
      return true;
    }
  );
});

test("factory rejects regardless of arguments", async () => {
  await assert.rejects(
    createJournalGatewayV3({
      referralId: "REF-SYNTH-056A",
    }),
    /M15_GATEWAY_NOT_CONFIGURED/
  );
});
