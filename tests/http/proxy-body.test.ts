import { expect, test } from "bun:test";
import { readProxyRequestBody } from "../../src/http/proxy-routing";

test("an oversized plain upload without a length is rejected and cancelled before EOF", async () => {
  const cancelled = Promise.withResolvers<undefined>();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let i = 0; i < 65; i++) controller.enqueue(chunk);
    },
    cancel() {
      cancelled.resolve(undefined);
    },
  });
  const request = new Request("http://localhost/openai/v1/responses", {
    method: "POST",
    body,
  });

  expect(await readProxyRequestBody(request)).toMatchObject({ status: 413 });
  await cancelled.promise;
});
