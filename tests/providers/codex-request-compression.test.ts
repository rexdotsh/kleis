import { expect, test } from "bun:test";
import { constants as zlibConstants, zstdDecompressSync } from "node:zlib";
import { encodeCodexRequestBody } from "../../src/providers/proxies/codex-request-compression";

const MIB = 1024 * 1024;
const encode = (body: string, signal = new AbortController().signal) =>
  encodeCodexRequestBody(new Headers(), body, signal);
const decode = (frame: string | Uint8Array): string =>
  zstdDecompressSync(frame, {
    params: { [zlibConstants.ZSTD_d_windowLogMax]: 19 },
  }).toString();

test("large bodies sent together each keep their own content within the zstd window", async () => {
  const bodies = [1, 65, 40, 2, 3].map((mib, index) =>
    `${index}-body `.repeat(Math.ceil((mib * MIB) / 7))
  );
  const frames = await Promise.all(bodies.map((body) => encode(body)));
  for (const [index, frame] of frames.entries()) {
    expect(decode(frame) === bodies[index]).toBe(true);
  }
}, 30_000);

test("requests cancelled before or during compression don't block later ones", async () => {
  const body = "x".repeat(40 * MIB);
  const cancelled = Array.from({ length: 4 }, () => new AbortController());
  const results = Promise.allSettled(
    cancelled.map((controller) => encode(body, controller.signal))
  );
  for (const controller of cancelled) {
    controller.abort(new Error("client left"));
  }

  const [, ...waiting] = await results;
  expect(waiting.map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
    "rejected",
  ]);
  expect(decode(await encode("y".repeat(MIB)))).toBe("y".repeat(MIB));
});
