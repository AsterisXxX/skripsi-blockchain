/**
 * M17 - bounded read-only Fabric full-block replay.
 *
 * Caller must provide a trusted Network associated with
 * referralchannel and expected metadata from durable
 * server-side records.
 *
 * No submit, SQLite mutation, retry, or registry commit.
 */

import {
  verifyFabricFinalityEvidenceM17,
} from "./fabricFinalityEvidenceM17.js";

export async function replayFabricFinalityM17({
  network,
  expected,
  startBlock = 0,
  timeoutMs = 10000,
  maxBlocks = 1000,
} = {}) {
  if (
    typeof network?.addBlockListener !== "function" ||
    typeof network?.removeBlockListener !== "function" ||
    !/^[a-f0-9]{64}$/.test(expected?.transactionId ?? "") ||
    !Number.isSafeInteger(startBlock) ||
    startBlock < 0 ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 100 ||
    timeoutMs > 60000 ||
    !Number.isInteger(maxBlocks) ||
    maxBlocks < 1 ||
    maxBlocks > 100000
  ) {
    throw new Error("M17_REPLAY_PRECONDITION_FAILED");
  }

  let completed = false;
  let registered = false;
  let timer;
  let blocksObserved = 0;
  let finish;

  const completion = new Promise(resolve => {
    finish = result => {
      if (completed) return;
      completed = true;

      clearTimeout(timer);

      if (registered) {
        try {
          network.removeBlockListener(listener);
        } catch {
          // A cleanup problem cannot authorize commit.
        }
      }

      resolve(Object.freeze({
        ...result,
        blocksObserved,
        allowFabricRetry: false,
        allowRegistryCommit: false,
      }));
    };
  });

  const listener = async block => {
    if (completed) return;

    try {
      if (
        !block ||
        typeof block.getTransactionEvents !== "function"
      ) {
        finish({
          status: "inconclusive",
          reason: "FULL_BLOCK_REQUIRED",
        });
        return;
      }

      blocksObserved += 1;
      const events = block.getTransactionEvents();

      if (!Array.isArray(events)) {
        throw new Error("INVALID_TRANSACTION_EVENTS");
      }

      for (const event of events) {
        if (event?.transactionId !== expected.transactionId) {
          continue;
        }

        // Only accept a transaction attached to the
        // full block delivered by this listener.
        if (
          typeof event.getBlockEvent !== "function" ||
          event.getBlockEvent() !== block
        ) {
          finish({
            status: "rejected",
            reason: "TRANSACTION_BLOCK_BINDING_INVALID",
          });
          return;
        }

        const evidence = verifyFabricFinalityEvidenceM17({
          event,
          expected,
        });

        if (!evidence.verified) {
          finish({
            status: "rejected",
            reason: evidence.reason,
          });
          return;
        }

        finish({
          status: "verified",
          transactionId: expected.transactionId,
          referralId: expected.referralId,
          documentHash: expected.documentHash,
          blockNumber: String(block.blockNumber),
        });
        return;
      }

      if (blocksObserved >= maxBlocks) {
        finish({
          status: "inconclusive",
          reason: "REPLAY_SCAN_LIMIT",
        });
      }
    } catch {
      finish({
        status: "inconclusive",
        reason: "REPLAY_BLOCK_PROCESSING_FAILED",
      });
    }
  };

  timer = setTimeout(() => {
    finish({
      status: "inconclusive",
      reason: "REPLAY_TIMEOUT",
    });
  }, timeoutMs);

  try {
    await network.addBlockListener(listener, {
      type: "full",
      startBlock,
    });

    registered = true;

    // Listener might have completed during registration.
    if (completed) {
      try {
        network.removeBlockListener(listener);
      } catch {}
    }
  } catch {
    finish({
      status: "inconclusive",
      reason: "REPLAY_LISTENER_UNAVAILABLE",
    });
  }

  return await completion;
}
