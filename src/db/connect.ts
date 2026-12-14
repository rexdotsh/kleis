import { createClient, LibsqlError } from "@libsql/client";
import { Sqlite3Client } from "@libsql/client/sqlite3";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/libsql";
import { AsyncLocalStorage } from "node:async_hooks";

import * as schema from "./schema";

class TransactionReentryError extends Error {}

export const connectDatabase = async (url: string, authToken: string) => {
  // SQLite waits on the event loop that streams model responses. Keep the
  // wait short and discard the connection if the lock outlasts it.
  const client = createClient({ url, authToken, timeout: 250 });
  const database = drizzle(client, { schema });
  if (!(client instanceof Sqlite3Client)) {
    return database;
  }
  // Standalone files default to rollback journals, where readers block commits.
  await client.execute("PRAGMA journal_mode = WAL");

  // A second synchronous writer would block the event loop that must commit
  // the first. Queue whole Drizzle transactions, not their individual queries.
  let tail = Promise.resolve();
  const owner = new AsyncLocalStorage<{ active: boolean }>();
  const exclusive =
    <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
    async (...args: Args): Promise<Result> => {
      if (owner.getStore()?.active) {
        throw new TransactionReentryError(
          "Use tx instead of the outer database inside a SQLite transaction"
        );
      }
      const previous = tail;
      const { promise, resolve } = Promise.withResolvers<undefined>();
      tail = promise;
      await previous;
      const scope = { active: true };
      try {
        return await owner.run(scope, run, ...args);
      } catch (error) {
        const cause = error instanceof DrizzleQueryError ? error.cause : error;
        if (cause instanceof TransactionReentryError) {
          throw cause;
        }
        // A busy statement stays active and breaks the next COMMIT on this
        // connection: https://github.com/tursodatabase/libsql-client-ts/issues/352
        if (cause instanceof LibsqlError && cause.code === "SQLITE_BUSY") {
          await client.reconnect();
        }
        throw error;
      } finally {
        scope.active = false;
        resolve(undefined);
      }
    };

  client.execute = exclusive(client.execute.bind(client));
  client.batch = exclusive(client.batch.bind(client));
  database.transaction = exclusive(database.transaction.bind(database));
  return database;
};
