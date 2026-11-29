import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// libSQL fails to open a local `file:` database whose directory is missing.
export const ensureDatabaseDirectory = (url: string): void => {
  if (!url.startsWith("file:")) {
    return;
  }
  const [path = ""] = url
    .slice("file:".length)
    .replace(/^\/\/(localhost)?/, "")
    .split("?");
  if (path === "" || path.startsWith(":memory:")) {
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
};
