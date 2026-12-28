import { createClient, LibsqlError } from "@libsql/client";
import { Sqlite3Client } from "@libsql/client/sqlite3";
import { expandConfig, isInMemoryConfig } from "@libsql/core/config";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle } from "drizzle-orm/libsql";
import { AsyncLocalStorage } from "node:async_hooks";

import { errorLogFields, logWarn } from "../utils/log";
import * as schema from "./schema";

class TransactionReentryError extends Error {}

const isRead = (statement: unknown): boolean =>
  typeof statement === "object" &&
  statement !== null &&
  "sql" in statement &&
  typeof statement.sql === "string" &&
  /^\s*select\b/iu.test(statement.sql);

// Bun reports a connection that closed before the response as ECONNRESET. The
// statement may already have run, so only reads are safe to send again.
const retryDroppedRead =
  <Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) =>
  async (...args: Args): Promise<Result> => {
    try {
      return await run(...args);
    } catch (error) {
      const dropped =
        error instanceof Error &&
        "code" in error &&
        error.code === "ECONNRESET";
      if (!dropped || ![args[0]].flat().every(isRead)) {
        throw error;
      }
      logWarn("database_read_retried", errorLogFields(error));
      return run(...args);
    }
  };

export const connectDatabase = (url: string, authToken: string) => {
  const client = createClient({ url, authToken });
  const database = drizzle(client, { schema });
  if (!(client instanceof Sqlite3Client)) {
    client.execute = retryDroppedRead(client.execute.bind(client));
    client.batch = retryDroppedRead(client.batch.bind(client));
    return database;
  }
  // Reopening a temporary or in-memory database would lose its contents.
  const config = expandConfig({ url }, true);
  if (!config.path || isInMemoryConfig(config)) {
    return database;
  }

  // libSQL runs SQLite synchronously but reports errors through promises.
  // Keep the next call off the connection until we know it's safe to reuse.
  let tail = Promise.resolve();
  let reconnect = false;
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
        if (reconnect) {
          await client.reconnect();
          reconnect = false;
        }
        return await owner.run(scope, run, ...args);
      } catch (error) {
        const cause = error instanceof DrizzleQueryError ? error.cause : error;
        if (cause instanceof TransactionReentryError) {
          throw cause;
        }
        // A busy statement stays active and breaks the next COMMIT on this
        // connection: https://github.com/tursodatabase/libsql-client-ts/issues/352
        if (
          cause instanceof LibsqlError &&
          cause.code.startsWith("SQLITE_BUSY")
        ) {
          client.close();
          reconnect = true;
        }
        throw error;
      } finally {
        scope.active = false;
        resolve(undefined);
      }
    };

  client.execute = exclusive(client.execute.bind(client));
  client.batch = exclusive(client.batch.bind(client));
  // Hold the queue through commit or rollback. Queries on tx use its own handle.
  database.transaction = exclusive(database.transaction.bind(database));
  return database;
};
