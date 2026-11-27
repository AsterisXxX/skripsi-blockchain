import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const backend = resolve(
  dirname(fileURLToPath(import.meta.url)), ".."
);

const PRELOAD = "./src/bootstrap/fabricSafeLoggerV3.mjs";
const SENTINEL = "PATIENT_SECRET_SYNTHETIC_046";

function runChild(code, options = {}) {
  return execFileSync(
    process.execPath,
    [
      "--import",
      PRELOAD,
      "--input-type=module",
      "--eval",
      code,
    ],
    {
      cwd: backend,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
        HFC_LOGGING: JSON.stringify({
          debug: "console",
        }),
      },
      ...options,
    }
  );
}

const loggerProbe = `
  import assert from "node:assert/strict";
  import { createRequire } from "node:module";

  const require = createRequire(import.meta.url);
  const utils = require("fabric-common/lib/Utils");
  const sentinel = ${JSON.stringify(SENTINEL)};

  const logger = utils.getLogger("M15Probe");

  for (const level of [
    "debug", "info", "warn", "error"
  ]) {
    logger[level]("private=%s", sentinel);
  }

  assert.equal(
    typeof global.hfc?.logger?.debug,
    "function"
  );

  console.log("PRELOAD_LOGGER_PASS");
`;

const sdkProbe = `
  import assert from "node:assert/strict";

  // Static import: preload must run before this
  // dependency graph is evaluated.
  import fabricNetwork from "fabric-network";

  import { createRequire } from "node:module";
  const require = createRequire(import.meta.url);

  const { Client, IdentityContext } =
    require("fabric-common");
  const { msp } = require("fabric-protos");

  const sentinel = ${JSON.stringify(SENTINEL)};

  assert.equal(
    typeof fabricNetwork.Gateway,
    "function"
  );

  const creator = Buffer.from(
    msp.SerializedIdentity.encode({
      mspid: "Org1MSP",
      id_bytes: Buffer.from("SYNTHETIC_046"),
    }).finish()
  );

  const user = {
    getName: () => "synthetic-046",
    getMspid: () => "Org1MSP",
    getIdentity: () => ({
      serialize: () => Buffer.from(creator),
    }),
  };

  const client = new Client("nexusmed-preload-046");

  const context = new IdentityContext(
    user, client
  ).calculateTransactionId();

  const endorsement = client
    .newChannel("referralchannel")
    .newEndorsement("rujukan");

  const bytes = endorsement.build(context, {
    fcn: "CreateReferral",
    args: [
      "REF-SYNTH-046",
      sentinel,
      "Org2MSP",
      "a".repeat(64),
      "2026-11-19T00:45:00.000Z",
    ],
    generateTransactionId: false,
  });

  assert.ok(bytes.length > 0);
  assert.equal(
    endorsement.getTransactionId(),
    context.transactionId
  );

  console.log("SDK_PRELOAD_PASS");
`;

test("preload registers safe logger in child process", () => {
  const output = runChild(loggerProbe);

  assert.match(output, /PRELOAD_LOGGER_PASS/);
  assert.equal(output.includes(SENTINEL), false);
});

test("debug environment cannot expose synthetic patient ID", () => {
  const output = runChild(loggerProbe);

  assert.equal(output.includes(SENTINEL), false);
  assert.equal(output.includes("private="), false);
});

test("static Fabric SDK import works after preload", () => {
  const output = runChild(sdkProbe);

  assert.match(output, /SDK_PRELOAD_PASS/);
  assert.equal(output.includes(SENTINEL), false);
});

test("synthetic proposal does not emit patient ID", () => {
  const output = runChild(sdkProbe);

  assert.equal(output.includes(SENTINEL), false);
  assert.equal(output.includes("adding arg"), false);
});

test("preload is repeatable across fresh processes", () => {
  for (let i = 0; i < 2; i++) {
    const output = runChild(loggerProbe);
    assert.match(output, /PRELOAD_LOGGER_PASS/);
    assert.equal(output.includes(SENTINEL), false);
  }
});
