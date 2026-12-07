import { userInfo } from "node:os";
import {
  assertUbuntuM17GatewayReadPolicy,
} from "../config/m17UbuntuGatewayReadPolicy.js";

const REFERRAL_ID = /^[A-Za-z0-9_-]{1,80}$/;

/**
 * Fixed, read-only Fabric query.
 * Does not expose submitTransaction or transaction creation.
 */
export async function evaluateM17ReferralReadOnly(
  contract,
  referralId,
) {
  if (!REFERRAL_ID.test(referralId ?? "")) {
    throw new Error("M17_READ_INVALID_REFERRAL_ID");
  }

  if (typeof contract?.evaluateTransaction !== "function") {
    throw new Error("M17_READ_CONTRACT_UNAVAILABLE");
  }

  const result = await contract.evaluateTransaction(
    "GetReferral",
    referralId,
  );

  const record = JSON.parse(result.toString("utf8"));

  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    record.referralId !== referralId
  ) {
    throw new Error("M17_READ_RESPONSE_INVALID");
  }

  return record;
}

/**
 * Runtime-bound wrapper.
 * A Gateway must already have been supplied by a separate,
 * audited staging-only read connection factory.
 *
 * Does not create a Gateway, connect to Fabric,
 * mutate registry state, or perform writes.
 */
export async function readUbuntuM17Referral({
  gateway,
  referralId,
}) {
  const identity = {
    username: userInfo().username,
    uid: process.getuid(),
  };

  assertUbuntuM17GatewayReadPolicy(
    process.env,
    identity,
  );

  if (
    !gateway ||
    typeof gateway.getNetwork !== "function"
  ) {
    throw new Error("M17_READ_GATEWAY_UNAVAILABLE");
  }

  const network = await gateway.getNetwork(
    "referralchannel",
  );

  const contract = network.getContract("rujukan");

  return evaluateM17ReferralReadOnly(
    contract,
    referralId,
  );
}
