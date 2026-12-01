import test from "node:test";
import assert from "node:assert/strict";

import {
  LEGACY_M17_DB,
  isLegacyM17DatabaseRuntime,
  isLegacyM17GatewayRuntime,
  isLegacyM17LiveRuntime,
} from "../src/config/m17StagingRuntimeGuard.js";

const valid = {
  NODE_ENV: "staging",
  WSL_DISTRO_NAME: "NEXUSMED-M17",
  HOME: "/home/nexus/nexusmed-m17/data/backend-home",
  NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
  NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "true",
  NEXUSMED_FABRIC_JOURNAL_MODE: "disabled",
};

test("legacy M17 database runtime retains its boundary", () => {
  assert.equal(isLegacyM17DatabaseRuntime(valid), true);

  for (const key of [
    "NODE_ENV",
    "WSL_DISTRO_NAME",
    "HOME",
    "NEXUSMED_M17_STAGING_DATABASE_ENABLED",
  ]) {
    const invalid = { ...valid };
    delete invalid[key];

    assert.equal(
      isLegacyM17DatabaseRuntime(invalid),
      false,
      `missing ${key} must reject`
    );
  }
});

test("Ubuntu staging is not implicitly authorized", () => {
  const ubuntu = {
    ...valid,
    WSL_DISTRO_NAME: "Ubuntu-24.04",
    HOME: "/home/asa",
  };

  assert.equal(isLegacyM17DatabaseRuntime(ubuntu), false);
  assert.equal(isLegacyM17GatewayRuntime(ubuntu), false);
  assert.equal(
    isLegacyM17LiveRuntime(
      { name: LEGACY_M17_DB },
      { env: ubuntu }
    ),
    false
  );
});

test("gateway requires explicit enablement", () => {
  assert.equal(
    isLegacyM17GatewayRuntime({
      ...valid,
      NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
    }),
    false
  );
});

test("live runtime requires exact database identity", () => {
  assert.equal(
    isLegacyM17LiveRuntime(
      { name: LEGACY_M17_DB },
      { env: valid, requireJournalDisabled: true }
    ),
    true
  );

  assert.equal(
    isLegacyM17LiveRuntime(
      { name: "/home/asa/.local/share/nexusmed/auth.db" },
      { env: valid }
    ),
    false
  );

  assert.equal(
    isLegacyM17LiveRuntime(
      { name: LEGACY_M17_DB },
      {
        env: {
          ...valid,
          NEXUSMED_FABRIC_JOURNAL_MODE: "prepare_only",
        },
        requireJournalDisabled: true,
      }
    ),
    false
  );
});

test("production and absent runtime are rejected", () => {
  assert.equal(isLegacyM17DatabaseRuntime({}), false);

  assert.equal(
    isLegacyM17LiveRuntime(
      { name: LEGACY_M17_DB },
      { env: { ...valid, NODE_ENV: "production" } }
    ),
    false
  );
});

// STG08_UBUNTU_DATABASE_TESTS
import {
  UBUNTU_M17_DB,
  isUbuntuM17DatabaseRuntime,
  isM17DatabaseRuntime,
} from "../src/config/m17StagingRuntimeGuard.js";

const ubuntuEnv = {
  NODE_ENV: "staging",
  WSL_DISTRO_NAME: "Ubuntu-24.04",
  HOME: "/home/nexusmed-staging",
  NEXUSMED_M17_STAGING_DATABASE_ENABLED: "true",
  NEXUSMED_M17_STAGING_GATEWAY_ENABLED: "false",
  NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED: "false",
};

const stagingIdentity = {
  username: "nexusmed-staging",
  uid: 1001,
};

test("STG08 accepts isolated Ubuntu staging DB identity", () => {
  assert.equal(
    isUbuntuM17DatabaseRuntime(
      ubuntuEnv,
      stagingIdentity
    ),
    true
  );

  assert.equal(
    UBUNTU_M17_DB,
    "/home/nexusmed-staging/.local/share/" +
      "nexusmed/test/auth-test.db"
  );
});

test("STG08 rejects wrong Linux identity", () => {
  for (const identity of [
    { username: "asa", uid: 1000 },
    { username: "root", uid: 0 },
    { username: "nexusmed-staging", uid: 0 },
  ]) {
    assert.equal(
      isUbuntuM17DatabaseRuntime(
        ubuntuEnv,
        identity
      ),
      false
    );
  }
});

test("STG08 rejects production home and distro", () => {
  for (const env of [
    { ...ubuntuEnv, NODE_ENV: "production" },
    { ...ubuntuEnv, HOME: "/home/asa" },
    { ...ubuntuEnv, WSL_DISTRO_NAME: "NEXUSMED-M17" },
    {
      ...ubuntuEnv,
      NEXUSMED_M17_STAGING_DATABASE_ENABLED: "false",
    },
  ]) {
    assert.equal(
      isUbuntuM17DatabaseRuntime(
        env,
        stagingIdentity
      ),
      false
    );
  }
});

test("STG08 refuses real submission and gateway flags", () => {
  for (const key of [
    "NEXUSMED_M17_HTTP_REAL_SUBMIT_ENABLED",
    "NEXUSMED_M17_STAGING_GATEWAY_ENABLED",
  ]) {
    assert.equal(
      isUbuntuM17DatabaseRuntime(
        { ...ubuntuEnv, [key]: "true" },
        stagingIdentity
      ),
      false
    );
  }
});

test("STG08 preserves the legacy M17 database runtime", () => {
  assert.equal(isM17DatabaseRuntime(valid), true);
  assert.equal(
    isM17DatabaseRuntime({
      ...valid,
      NODE_ENV: "production",
    }),
    false
  );
});
