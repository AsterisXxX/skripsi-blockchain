import test from "node:test";
import assert from "node:assert/strict";

import {
  buildUbuntuM17ReadProfile,
  queryUbuntuM17Referral,
} from "../src/services/m17UbuntuReadGatewayFactory.js";

const PEER =
  "peer0.org1.m17-isolated.example.com";

test("profile targets only isolated Org1 peer", () => {
  const profile = buildUbuntuM17ReadProfile(
    "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----",
  );

  assert.equal(
    profile.peers[PEER].url,
    "grpcs://127.0.0.1:37051",
  );

  assert.equal(
    profile.peers[PEER].grpcOptions[
      "ssl-target-name-override"
    ],
    PEER,
  );

  assert.equal(
    profile.organizations.Org1.mspid,
    "Org1MSP",
  );

  assert.deepEqual(
    Object.keys(profile.peers),
    [PEER],
  );

  assert.equal(
    profile.orderers,
    undefined,
  );

  assert.equal(
    profile.channels.referralchannel.peers[PEER]
      .chaincodeQuery,
    true,
  );
});

test("missing TLS CA rejected", () => {
  assert.throws(
    () => buildUbuntuM17ReadProfile(""),
    /M17_READ_TLS_CA_INVALID/,
  );
});

test("developer runtime denied before credentials", async () => {
  await assert.rejects(
    queryUbuntuM17Referral("M17SYNTH001"),
    /M17_UBUNTU_(READONLY_GATE|IDENTITY)_REJECTED/,
  );
});
