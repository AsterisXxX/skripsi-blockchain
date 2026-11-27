/**
 * NexusMed M15: safe Fabric application error boundary.
 *
 * Never reads, formats, serializes, or logs the
 * original SDK error.
 *
 * Does not authorize retry or registry commit.
 *
 * Candidate only; not wired to production routes.
 */

const PHASES = new Set([
  "connection",
  "preparation",
  "submission",
  "evidence",
]);

export function safeFabricFailureV3({
  phase,
  error: _untrustedError,
} = {}) {
  if (!PHASES.has(phase)) {
    throw new Error("FABRIC_SAFE_BOUNDARY_INVALID_PHASE");
  }

  // Important: never inspect _untrustedError.
  // Getter properties and custom toString()
  // may themselves have side effects.
  return Object.freeze({
    code: "FABRIC_OPERATION_UNCONFIRMED",
    phase,
    status: "pending_review",
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}

/**
 * Safe logging requires an injected application logger.
 * The SDK error object must never be passed to it.
 */
export function logSafeFabricFailureV3(
  logger,
  failure
) {
  if (
    !logger ||
    typeof logger.warn !== "function" ||
    !failure ||
    failure.code !== "FABRIC_OPERATION_UNCONFIRMED" ||
    !PHASES.has(failure.phase)
  ) {
    throw new Error("FABRIC_SAFE_LOG_INVALID_INPUT");
  }

  logger.warn(
    "FABRIC_OPERATION_UNCONFIRMED phase=%s",
    failure.phase
  );
}
