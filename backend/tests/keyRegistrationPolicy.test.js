import test from "node:test";
import assert from "node:assert/strict";

import {
  isKeyRegistrationEnabled,
} from "../src/services/keyRegistrationPolicy.js";

test("production defaults to disabled", () => {
  assert.equal(
    isKeyRegistrationEnabled({ NODE_ENV: "production" }),
    false
  );
});

test("production requires explicit opt-in", () => {
  assert.equal(
    isKeyRegistrationEnabled({
      NODE_ENV: "production",
      NEXUSMED_KEY_REGISTRATION_ENABLED: "true",
    }),
    true
  );
});

test("test mode supports controlled registration", () => {
  assert.equal(
    isKeyRegistrationEnabled({
      NODE_ENV: "test",
      NEXUSMED_KEY_REGISTRATION_ENABLED: "true",
    }),
    true
  );
});

test("development cannot silently register keys", () => {
  assert.equal(
    isKeyRegistrationEnabled({
      NODE_ENV: "development",
      NEXUSMED_KEY_REGISTRATION_ENABLED: "true",
    }),
    false
  );
});

test("false-like values do not enable registration", () => {
  for (const value of ["false", "1", "TRUE", ""]) {
    assert.equal(
      isKeyRegistrationEnabled({
        NODE_ENV: "production",
        NEXUSMED_KEY_REGISTRATION_ENABLED: value,
      }),
      false
    );
  }
});

test("PR01 staging registration requires both opt-ins", () => {
  const base = {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "Ubuntu-24.04",
    HOME: "/home/nexusmed-staging",
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
    NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "false",
  };

  assert.equal(isKeyRegistrationEnabled(base), false);

  assert.equal(
    isKeyRegistrationEnabled({
      ...base,
      NEXUSMED_KEY_REGISTRATION_ENABLED: "true",
    }),
    false
  );

  assert.equal(
    isKeyRegistrationEnabled({
      ...base,
      NEXUSMED_M17_STAGING_KEY_REGISTRATION_ENABLED: "true",
    }),
    false
  );
});

test("PR01 staging registration rejects real submission flags", () => {
  const base = {
    NODE_ENV: "staging",
    WSL_DISTRO_NAME: "Ubuntu-24.04",
    HOME: "/home/nexusmed-staging",
    NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
    NEXUSMED_KEY_REGISTRATION_ENABLED: "true",
    NEXUSMED_M17_STAGING_KEY_REGISTRATION_ENABLED: "true",
  };

  for (const flag of [
    "NEXUSMED_M17_STAGING_GATEWAY_ENABLED",
    "NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED",
  ]) {
    assert.equal(
      isKeyRegistrationEnabled({
        ...base,
        [flag]: "true",
      }),
      false
    );
  }
});

test("PR01 production cannot use staging-only opt-in", () => {
  assert.equal(
    isKeyRegistrationEnabled({
      NODE_ENV: "production",
      NEXUSMED_M17_STAGING_KEY_REGISTRATION_ENABLED: "true",
    }),
    false
  );
});
