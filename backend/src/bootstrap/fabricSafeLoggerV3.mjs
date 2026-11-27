/**
 * NexusMed M15 - candidate Fabric SDK safe logger.
 *
 * Load using Node --import BEFORE the application
 * entrypoint and its static dependency graph.
 *
 * This module does not start the server, connect
 * to Fabric, or inspect environment secrets.
 *
 * All SDK message bodies are intentionally discarded.
 * Production observability requires separately designed
 * structured, non-sensitive application events.
 */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { setLogger } = require("fabric-common/lib/Utils");

const noop = () => {};

const safeLogger = Object.freeze({
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
});

setLogger(safeLogger);
