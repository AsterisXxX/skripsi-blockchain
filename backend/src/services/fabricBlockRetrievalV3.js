/**
 * NexusMed M15 - candidate QSCC block retrieval adapter.
 *
 * Caller supplies a QSCC contract from a separately
 * authenticated Fabric connection.
 *
 * This adapter does NOT:
 * - create a Fabric connection
 * - authenticate the returned block
 * - submit any transaction
 * - write to SQLite, Fabric, or MinIO
 * - authorize recovery or registry commit
 *
 * Actual QSCC availability must be tested separately.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { BlockDecoder } = require("fabric-common");

const TXID = /^[a-f0-9]{64}$/;
const CHANNEL = "referralchannel";
const MAX_BLOCK_BYTES = 16 * 1024 * 1024;

function fail(reason) {
  throw new Error(`FABRIC_BLOCK_RETRIEVAL_${reason}`);
}

export async function retrieveFabricBlockV3({
  contract,
  transactionId,
  decodeBlock = (bytes) => BlockDecoder.decode(bytes),
} = {}) {
  if (
    !contract ||
    typeof contract.evaluateTransaction !== "function" ||
    typeof transactionId !== "string" ||
    !TXID.test(transactionId) ||
    typeof decodeBlock !== "function"
  ) {
    fail("INVALID_INPUT");
  }

  let bytes;

  try {
    bytes = await contract.evaluateTransaction(
      "GetBlockByTxID",
      CHANNEL,
      transactionId
    );
  } catch {
    // Never leak SDK errors that may contain sensitive
    // request or infrastructure information.
    fail("QUERY_UNAVAILABLE");
  }

  if (
    !Buffer.isBuffer(bytes) ||
    bytes.length === 0 ||
    bytes.length > MAX_BLOCK_BYTES
  ) {
    fail("INVALID_BLOCK_RESPONSE");
  }

  let block;

  try {
    block = decodeBlock(bytes);
  } catch {
    fail("BLOCK_DECODE_FAILED");
  }

  if (
    !block ||
    typeof block !== "object" ||
    Array.isArray(block) ||
    !Array.isArray(block.data?.data) ||
    block.data.data.length === 0 ||
    !Array.isArray(block.metadata?.metadata?.[2])
  ) {
    fail("INVALID_DECODED_BLOCK");
  }

  return block;
}
