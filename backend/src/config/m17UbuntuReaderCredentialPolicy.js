/**
 * M17 Ubuntu dedicated evidence-reader credential policy.
 *
 * Offline pure validation only.
 * No network, filesystem I/O, or credential disclosure.
 */

export function assertUbuntuM17ReaderCredentialPolicy(
  env = process.env,
) {
  const writerAccess = env.MINIO_ACCESS_KEY;
  const writerSecret = env.MINIO_SECRET_KEY;

  const readerAccess = env.MINIO_READER_ACCESS_KEY;
  const readerSecret = env.MINIO_READER_SECRET_KEY;

  const valid = (value) =>
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\r\n]/.test(value);

  if (!valid(readerAccess) || !valid(readerSecret)) {
    throw new Error(
      "M17_READER_CREDENTIALS_REQUIRED"
    );
  }

  if (!valid(writerAccess) || !valid(writerSecret)) {
    throw new Error(
      "M17_WRITER_CREDENTIALS_REQUIRED"
    );
  }

  if (
    readerAccess === writerAccess ||
    readerSecret === writerSecret
  ) {
    throw new Error(
      "M17_READER_WRITER_CREDENTIAL_COLLISION"
    );
  }

  // Never expose either credential through this policy.
  return Object.freeze({
    dedicatedReaderRequired: true,
    writerCredentialFallback: false,
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
