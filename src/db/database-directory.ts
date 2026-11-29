import { expandConfig, isInMemoryConfig } from "@libsql/core/config";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// libSQL fails to open a local `file:` database whose directory is missing.
// The path comes from the same parser `createClient` uses, so it matches the
// file libSQL opens.
export const ensureDatabaseDirectory = (url: string): void => {
  if (url === "") {
    return;
  }
  const config = expandConfig({ url }, true);
  if (config.scheme !== "file" || isInMemoryConfig(config)) {
    return;
  }
  const host = config.authority?.host.toLowerCase();
  if (host && host !== "localhost") {
    return;
  }
  mkdirSync(dirname(config.path), { recursive: true });
};
