/**
 * M17 Ubuntu isolated storage reader factory candidate.
 *
 * Offline integration only.
 * The clientFactory is a trusted internal dependency.
 * No credential or client exposure in returned interface.
 * No HTTP, Fabric, migration or SQLite write.
 */

import {
  assertUbuntuM17StorageReadPolicy,
} from "../config/m17UbuntuStorageReadPolicy.js";

import {
  createUbuntuM17StoredDocumentReader,
} from "./m17UbuntuStoredDocumentReader.js";

import {
  assertUbuntuM17ReaderCredentialPolicy,
} from "../config/m17UbuntuReaderCredentialPolicy.js";

export function createUbuntuM17StoredDocumentFactory({
  env,
  identity,
  clientFactory,
} = {}) {
  // Validate runtime and storage isolation first.
  const policy = assertUbuntuM17StorageReadPolicy(
    env,
    identity,
  );

  // Mandatory dedicated-reader identity validation.
  // Never use the writer credentials as fallback.
  assertUbuntuM17ReaderCredentialPolicy(env);

  if (typeof clientFactory !== "function") {
    throw new Error("M17_STORAGE_CLIENT_FACTORY_INVALID");
  }

  const client = clientFactory({
    endPoint: policy.endpoint,
    port: policy.port,
    useSSL: policy.useSSL,
    accessKey: env.MINIO_READER_ACCESS_KEY,
    secretKey: env.MINIO_READER_SECRET_KEY,
  });

  const reader = createUbuntuM17StoredDocumentReader({
    minioClient: client,
    bucket: policy.bucket,
  });

  // Only expose a document-loading capability.
  return Object.freeze({
    loadStoredDocument: reader,
    allowFabricSubmit: false,
    allowFabricRetry: false,
    allowRegistryCommit: false,
  });
}
