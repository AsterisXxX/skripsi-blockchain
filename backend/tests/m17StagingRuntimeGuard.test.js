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
