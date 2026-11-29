import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

import { ensureDatabaseDirectory } from "./database-directory";
import * as schema from "./schema";

const url = process.env.TURSO_CONNECTION_URL ?? "";
ensureDatabaseDirectory(url);

const client = createClient({
  url,
  authToken: process.env.TURSO_AUTH_TOKEN ?? "",
});

export const db = drizzle(client, { schema });

export type Database = typeof db;
