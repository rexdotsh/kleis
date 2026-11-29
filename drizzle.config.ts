/* oxlint-disable typescript/no-non-null-assertion -- env vars required at runtime */
import { defineConfig } from "drizzle-kit";

import { ensureDatabaseDirectory } from "./src/db/database-directory";

ensureDatabaseDirectory(process.env.TURSO_CONNECTION_URL ?? "");

export default defineConfig({
  schema: "./src/db/schema.ts",
  out: "./drizzle/migrations",
  dialect: "turso",
  dbCredentials: {
    url: process.env.TURSO_CONNECTION_URL!,
    authToken: process.env.TURSO_AUTH_TOKEN!,
  },
});
