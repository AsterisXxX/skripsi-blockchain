import assert from "node:assert/strict";
import { test } from "node:test";

import {
  canonicalEnvelopeAADV2 as frontendCanonical,
  encodeEnvelopeAADV2 as frontendEncode,
} from "../../frontend/src/services/envelopeAAD.js";

import {
  canonicalEnvelopeAADV2 as backendCanonical,
  encodeEnvelopeAADV2 as backendEncode,
} from "../src/services/envelopeAAD.js";

function fixture(purpose = "content") {
  return {
    purpose,
    receiverKey: {
      institutionId: "org2",
      keyId: "synthetic-key-v1",
      version: 1,
      fingerprint: "a".repeat(64),
    },
  };
}

test("frontend and backend content AAD match", () => {
  const input = fixture("content");

  assert.equal(
    frontendCanonical(input),
    backendCanonical(input)
  );

  assert.deepEqual(
    Buffer.from(frontendEncode(input)),
    Buffer.from(backendEncode(input))
  );
});

test("frontend and backend wrapping AAD match", () => {
  const input = fixture("wrap");

  assert.deepEqual(
    Buffer.from(frontendEncode(input)),
    Buffer.from(backendEncode(input))
  );
});

test("content and wrapping domains are distinct", () => {
  assert.notEqual(
    frontendCanonical(fixture("content")),
    frontendCanonical(fixture("wrap"))
  );
});

test("property insertion order is deterministic", () => {
  const input = fixture();

  const reordered = {
    purpose: "content",
    receiverKey: {
      fingerprint: input.receiverKey.fingerprint,
      version: 1,
      keyId: "synthetic-key-v1",
      institutionId: "org2",
    },
  };

  assert.equal(
    frontendCanonical(input),
    frontendCanonical(reordered)
  );
});

test("receiver key ID mutation changes AAD", () => {
  const input = fixture();
  const changed = structuredClone(input);

  changed.receiverKey.keyId = "other-key";

  assert.notEqual(
    frontendCanonical(input),
    frontendCanonical(changed)
  );
});

test("receiver version mutation changes AAD", () => {
  const input = fixture();
  const changed = structuredClone(input);

  changed.receiverKey.version = 2;

  assert.notEqual(
    frontendCanonical(input),
    frontendCanonical(changed)
  );
});

test("fingerprint mutation changes AAD", () => {
  const input = fixture();
  const changed = structuredClone(input);

  changed.receiverKey.fingerprint = "b".repeat(64);

  assert.notEqual(
    frontendCanonical(input),
    frontendCanonical(changed)
  );
});

test("invalid AAD purpose rejected", () => {
  assert.throws(
    () => frontendCanonical(fixture("unknown")),
    /Invalid AAD purpose/
  );

  assert.throws(
    () => backendCanonical(fixture("unknown")),
    /Invalid AAD purpose/
  );
});

test("unexpected receiver fields rejected", () => {
  const input = fixture();

  input.receiverKey.privateKey = "forbidden";

  assert.throws(
    () => frontendCanonical(input),
    /Unexpected AAD context fields/
  );

  assert.throws(
    () => backendCanonical(input),
    /Unexpected AAD context fields/
  );
});

test("invalid receiver identity rejected", () => {
  const input = fixture();

  input.receiverKey.fingerprint = "invalid";

  assert.throws(
    () => frontendCanonical(input),
    /Invalid AAD receiver identity/
  );
});

test("AAD bytes contain explicit version domain", () => {
  const encoded = frontendEncode(fixture());

  const decoded = new TextDecoder().decode(encoded);

  assert.ok(decoded.startsWith("NexusMed-AAD-v2\n"));
  assert.ok(decoded.includes('"version":2'));
  assert.ok(decoded.includes('"purpose":"content"'));
});
