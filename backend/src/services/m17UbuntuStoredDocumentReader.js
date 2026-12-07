/**
 * M17 Ubuntu stored document reader candidate.
 *
 * Read-only adapter.
 * No MinIO client construction, credentials, HTTP,
 * Fabric submission, SQLite mutation or migration.
 *
 * Client and bucket must be supplied by trusted server code.
 */

const OBJECT_KEY =
  /^referrals\/[A-Za-z0-9_-]{1,80}\.json$/;

const MAX_DOCUMENT_BYTES = 1024 * 1024;

export function createUbuntuM17StoredDocumentReader({
  minioClient,
  bucket,
} = {}) {
  if (
    typeof minioClient?.getObject !== "function" ||
    typeof bucket !== "string" ||
    bucket.length === 0
  ) {
    throw new Error("M17_STORAGE_READER_CONFIG_INVALID");
  }

  return async function loadStoredDocument(objectKey) {
    if (
      typeof objectKey !== "string" ||
      !OBJECT_KEY.test(objectKey)
    ) {
      throw new Error("M17_STORAGE_OBJECT_KEY_INVALID");
    }

    const stream = await minioClient.getObject(
      bucket,
      objectKey,
    );

    if (
      !stream ||
      typeof stream[Symbol.asyncIterator] !== "function"
    ) {
      throw new Error("M17_STORAGE_STREAM_INVALID");
    }

    const chunks = [];
    let size = 0;

    try {
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk)) {
          throw new Error("M17_STORAGE_CHUNK_INVALID");
        }

        size += chunk.length;

        if (size > MAX_DOCUMENT_BYTES) {
          throw new Error("M17_STORAGE_OBJECT_TOO_LARGE");
        }

        chunks.push(chunk);
      }
    } catch (error) {
      stream.destroy?.();
      throw error;
    }

    if (size === 0) {
      throw new Error("M17_STORAGE_OBJECT_EMPTY");
    }

    return Buffer.concat(chunks);
  };
}
