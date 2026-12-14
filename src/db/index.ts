import { connectDatabase } from "./connect";
import { ensureDatabaseDirectory } from "./database-directory";

const url = process.env.TURSO_CONNECTION_URL ?? "";
ensureDatabaseDirectory(url);

export const db = await connectDatabase(
  url,
  process.env.TURSO_AUTH_TOKEN ?? ""
);

export type Database = typeof db;
