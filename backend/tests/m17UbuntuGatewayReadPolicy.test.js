import test from "node:test";
import assert from "node:assert/strict";

import {
  assertUbuntuM17GatewayReadPolicy,
  UBUNTU_M17_ENDPOINTS,
} from "../src/config/m17UbuntuGatewayReadPolicy.js";

const env = {
  NODE_ENV: "staging",
  WSL_DISTRO_NAME: "Ubuntu-24.04",
  HOME: "/home/nexusmed-staging",
  NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
  NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
  NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "false",
  NEXUSMED_M17_READONLY_GATEWAY_ENABLED: "true",
  NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",
};

const identity = {
  username: "nexusmed-staging",
  uid: 1001,
};

test("valid Ubuntu read-only runtime accepted", () => {
  assert.deepEqual(
    assertUbuntuM17GatewayReadPolicy(env, identity),
    UBUNTU_M17_ENDPOINTS,
  );
});

test("every runtime requirement is mandatory", () => {
  for (const key of Object.keys(env)) {
    const invalid = { ...env };
    delete invalid[key];

    assert.throws(
      () => assertUbuntuM17GatewayReadPolicy(invalid, identity),
      /M17_UBUNTU_READONLY_GATE_REJECTED/,
      key,
    );
  }
});

test("real submission and live Gateway remain disabled", () => {
  for (const key of [
    "NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED",
    "NEXUSMED_M17_STAGING_GATEWAY_ENABLED",
  ]) {
    assert.throws(
      () => assertUbuntuM17GatewayReadPolicy(
        { ...env, [key]: "true" },
        identity,
      ),
      /M17_UBUNTU_READONLY_GATE_REJECTED/,
    );
  }
});

test("wrong Linux identity rejected", () => {
  for (const invalid of [
    { username: "asa", uid: 1000 },
    { username: "root", uid: 0 },
    { username: "nexusmed-staging", uid: 0 },
    { username: "nexusmed-staging", uid: 999 },
  ]) {
    assert.throws(
      () => assertUbuntuM17GatewayReadPolicy(env, invalid),
      /M17_UBUNTU_IDENTITY_REJECTED/,
    );
  }
});

test("endpoint mapping matches isolated host ports", () => {
  assert.deepEqual(UBUNTU_M17_ENDPOINTS, {
    orderer: "grpcs://127.0.0.1:37050",
    org1: "grpcs://127.0.0.1:37051",
    org2: "grpcs://127.0.0.1:39051",
  });
});

test("production environment rejected", () => {
  assert.throws(
    () => assertUbuntuM17GatewayReadPolicy(
      { ...env, NODE_ENV: "production" },
      identity,
    ),
    /M17_UBUNTU_READONLY_GATE_REJECTED/,
  );
});
