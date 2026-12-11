/**
 * Imported by index.ts right after the telemetry preload and before every module that reads the configuration or
 * creates the storage directory while it loads, so a bad deployment ends in one readable message and exit code 1
 * instead of an uncaught-exception stack from whichever service happens to load first.
 */
import fs from "node:fs";
import {getConfig} from "./services/core/config.service";

function fail(write: () => void): never {
  write();
  process.exit(1);
}

const config = (() => {
  try {
    return getConfig();
  } catch (error) {
    return fail(() => process.stderr.write(`${(error as Error).message}\n`));
  }
})();

try {
  fs.mkdirSync(config.paths.storageDir, {recursive: true});
  fs.accessSync(config.paths.storageDir, fs.constants.W_OK);
} catch (error) {
  // The logger is safe to load now that the configuration is known to be valid.
  const {getLogger} = require("./services/core/logger.service") as typeof import("./services/core/logger.service");
  fail(() => getLogger().error(
    {event: "app.start_failed", code: (error as NodeJS.ErrnoException).code, storageDir: config.paths.storageDir},
    "Storage directory is not usable; server will not start",
  ));
}
