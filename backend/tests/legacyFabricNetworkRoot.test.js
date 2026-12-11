import test from "node:test";
import assert from "node:assert/strict";

import {
  resolveLegacyFabricNetworkRoot,
} from "../src/services/legacyFabricNetworkRoot.js";

const serviceDirectory =
  "/home/asa/nexusmed-releases/staged-9ec0262/backend/src/services";

test("preserves legacy default path", () => {
  assert.equal(
    resolveLegacyFabricNetworkRoot({ serviceDirectory }),
    "/home/asa/nexusmed-releases/staged-9ec0262/fabric-samples/test-network"
  );
});

test("accepts explicitly configured absolute root", () => {
  assert.equal(
    resolveLegacyFabricNetworkRoot({
      serviceDirectory,
      configuredRoot: "/opt/nexusmed-fabric/test-network",
    }),
    "/opt/nexusmed-fabric/test-network"
  );
});

test("rejects relative and empty overrides", () => {
  for (const configuredRoot of [
    "",
    "../fabric-samples",
    "fabric-samples/test-network",
  ]) {
    assert.throws(() =>
      resolveLegacyFabricNetworkRoot({
        serviceDirectory,
        configuredRoot,
      })
    );
  }
});

test("rejects noncanonical override paths", () => {
  assert.throws(() =>
    resolveLegacyFabricNetworkRoot({
      serviceDirectory,
      configuredRoot: "/opt/../tmp/fabric",
    })
  );
});

test("rejects invalid service directory", () => {
  assert.throws(() =>
    resolveLegacyFabricNetworkRoot({
      serviceDirectory: "./relative",
    })
  );
});
