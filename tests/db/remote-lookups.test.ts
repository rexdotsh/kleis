import { afterEach, beforeEach, expect, test } from "bun:test";

import type { Database } from "../../src/db";
import { connectDatabase } from "../../src/db/connect";
import {
  findActiveApiKeyByValue,
  revokeApiKey,
} from "../../src/db/repositories/api-keys";

const LOOKUP_TIMEOUT_MS = 100;

let server: Bun.Server<undefined>;
let database: Database;
let answered: PromiseWithResolvers<undefined>;

// Holds every request until `answered`, then reports one affected row and no
// results for each statement.
beforeEach(() => {
  answered = Promise.withResolvers<undefined>();
  server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const { requests } = (await request.json()) as {
        requests: { type: string }[];
      };
      await answered.promise;
      return Response.json({
        baton: null,
        base_url: null,
        results: requests.map(({ type }) => ({
          type: "ok",
          response: {
            type,
            result: {
              cols: [],
              rows: [],
              affected_row_count: 1,
              last_insert_rowid: null,
            },
          },
        })),
      });
    },
  });
  database = connectDatabase(
    `http://localhost:${server.port}`,
    "",
    LOOKUP_TIMEOUT_MS
  );
});

afterEach(async () => {
  answered.resolve(undefined);
  database.$client.close();
  await server.stop(true);
});

const lookUp = (key: string) =>
  findActiveApiKeyByValue(database, key, Date.now());

test("stalled lookups end, even when more are waiting than a client runs at once", async () => {
  const lookups = await Promise.allSettled(
    Array.from({ length: 25 }, (_, index) => lookUp(`kleis_${index}`))
  );
  expect(new Set(lookups.map(({ status }) => status))).toEqual(
    new Set(["rejected"])
  );

  answered.resolve(undefined);
  expect(await lookUp("kleis_later")).toBeNull();
});

test("a slow write is waited for, not reported as failed while it may still commit", async () => {
  const write = revokeApiKey(database, "key", Date.now());
  await Bun.sleep(4 * LOOKUP_TIMEOUT_MS);
  answered.resolve(undefined);
  expect(await write).toBe(true);
});
