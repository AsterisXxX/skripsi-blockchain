import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  safeFabricFailureV3,
  logSafeFabricFailureV3,
} from "../src/services/fabricSafeErrorBoundaryV3.js";

const SENTINEL = "PATIENT_SECRET_SYNTHETIC_047";

test("SDK error message is never returned", () => {
  const failure = safeFabricFailureV3({
    phase: "submission",
    error: new Error(SENTINEL),
  });

  assert.equal(
    failure.code,
    "FABRIC_OPERATION_UNCONFIRMED"
  );

  assert.equal(failure.allowFabricRetry, false);
  assert.equal(failure.allowRegistryCommit, false);

  assert.equal(
    JSON.stringify(failure).includes(SENTINEL),
    false
  );
});

test("SDK error stack is never returned", () => {
  const error = new Error("SYNTHETIC_FAILURE");
  error.stack = `stack:${SENTINEL}`;

  const failure = safeFabricFailureV3({
    phase: "submission",
    error,
  });

  assert.equal(
    JSON.stringify(failure).includes(SENTINEL),
    false
  );
});

test("error properties are never inspected", () => {
  const error = new Proxy({}, {
    get() {
      throw new Error("ERROR_OBJECT_WAS_INSPECTED");
    },
    ownKeys() {
      throw new Error("ERROR_OBJECT_WAS_ENUMERATED");
    },
  });

  assert.equal(
    safeFabricFailureV3({
      phase: "submission",
      error,
    }).status,
    "pending_review"
  );
});

test("invalid error phase is rejected", () => {
  assert.throws(
    () => safeFabricFailureV3({
      phase: "patientId",
      error: new Error(SENTINEL),
    }),
    /FABRIC_SAFE_BOUNDARY_INVALID_PHASE/
  );
});

test("only generic error information is logged", () => {
  const messages = [];

  const logger = {
    warn(...args) {
      messages.push(args);
    },
  };

  const failure = safeFabricFailureV3({
    phase: "submission",
    error: new Error(SENTINEL),
  });

  logSafeFabricFailureV3(logger, failure);

  assert.equal(messages.length, 1);
  assert.equal(
    JSON.stringify(messages).includes(SENTINEL),
    false
  );
});

test("invalid logger is rejected", () => {
  assert.throws(
    () => logSafeFabricFailureV3(
      console,
      { code: "OTHER", phase: "submission" }
    ),
    /FABRIC_SAFE_LOG_INVALID_INPUT/
  );
});

test("stdout and stderr contain no sensitive sentinel", () => {
  const script = `
    import {
      safeFabricFailureV3,
      logSafeFabricFailureV3
    } from "./src/services/fabricSafeErrorBoundaryV3.js";

    const sentinel = ${JSON.stringify(SENTINEL)};

    const sdkError = new Error(
      "SDK error with " + sentinel
    );

    sdkError.stack = "synthetic stack " + sentinel;

    const failure = safeFabricFailureV3({
      phase: "submission",
      error: sdkError,
    });

    logSafeFabricFailureV3(console, failure);

    console.log(JSON.stringify(failure));
  `;

  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      script,
    ],
    {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        NODE_OPTIONS: "",
      },
    }
  );

  assert.equal(child.error, undefined);
  assert.equal(child.status, 0);

  const output = [
    child.stdout,
    child.stderr,
  ].join("\n");

  assert.equal(output.includes(SENTINEL), false);
  assert.match(
    output,
    /FABRIC_OPERATION_UNCONFIRMED/
  );
});

test("boundary cannot convert failure into retry", () => {
  for (const phase of [
    "connection",
    "preparation",
    "submission",
    "evidence",
  ]) {
    const failure = safeFabricFailureV3({
      phase,
      error: new Error(SENTINEL),
    });

    assert.equal(failure.allowFabricRetry, false);
    assert.equal(failure.allowRegistryCommit, false);
    assert.ok(Object.isFrozen(failure));
  }
});
