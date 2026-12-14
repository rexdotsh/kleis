import { createClient, LibsqlError } from "@libsql/client";
import { Sqlite3Client } from "@libsql/client/sqlite3";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/libsql";

import * as schema from "./schema";

export const connectDatabase = async (url: string, authToken: string) => {
  // The file driver waits synchronously, so bound the pause for a checkpoint.
  const client = createClient({ url, authToken, timeout: 250 });
  const database = drizzle(client, { schema });
  if (!(client instanceof Sqlite3Client)) {
    return database;
  }
  await client.execute("PRAGMA journal_mode = WAL");

  // A second synchronous writer would block the event loop that must commit
  // the first. Queue whole Drizzle transactions, not their individual queries.
  let tail = Promise.resolve();
  const exclusive =
    <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      const previous = tail;
      const { promise, resolve } = Promise.withResolvers<undefined>();
      tail = promise;
      await previous;
      try {
        return await run(...args);
      } catch (error) {
        const cause = error instanceof DrizzleQueryError ? error.cause : error;
        // A busy statement stays active and breaks the next COMMIT on this
        // connection: https://github.com/tursodatabase/libsql-client-ts/issues/352
        if (cause instanceof LibsqlError && cause.code === "SQLITE_BUSY") {
          await client.reconnect();
        }
        throw error;
      } finally {
        resolve(undefined);
      }
    };

  client.execute = exclusive(client.execute.bind(client));
  client.batch = exclusive(client.batch.bind(client));
  database.transaction = exclusive(database.transaction.bind(database));
  return database;
};
