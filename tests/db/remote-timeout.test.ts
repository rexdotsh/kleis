import { expect, test } from "bun:test";

import { connectDatabase } from "../../src/db/connect";

test("queries work again after more stalled requests than the client runs at once", async () => {
  let stalled = true;
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: () =>
      stalled
        ? new Promise<Response>(() => undefined)
        : Response.json({
            baton: null,
            base_url: null,
            results: [
              {
                type: "ok",
                response: {
                  type: "execute",
                  result: {
                    cols: [{ name: "one" }],
                    rows: [[{ type: "integer", value: "1" }]],
                    affected_row_count: 0,
                    last_insert_rowid: null,
                  },
                },
              },
              { type: "ok", response: { type: "close" } },
            ],
          }),
  });
  const database = connectDatabase(`http://localhost:${server.port}`, "", 200);
  try {
    const reads = Array.from({ length: 25 }, () =>
      database.$client.execute("select 1 as one")
    );
    const settled = Promise.allSettled(reads);
    await Bun.sleep(50);
    stalled = false;
    const result = await database.$client.execute("select 1 as one");
    expect(result.rows[0]?.one).toBe(1);
    expect((await settled).slice(0, 20)).toEqual(
      Array.from({ length: 20 }, () =>
        expect.objectContaining({ status: "rejected" })
      )
    );
  } finally {
    database.$client.close();
    await server.stop(true);
  }
});
