import { promisify } from "node:util";
import { constants as zlibConstants, gzip, zstdCompress } from "node:zlib";

const gzipAsync = promisify(gzip);
const zstdCompressAsync = promisify(zstdCompress);

const CODEX_ZSTD_MIN_BODY_LENGTH = 256 * 1024;
// Uncompressed bodies over 1 MiB have been answered with an Envoy 503.
// https://github.com/anomalyco/opencode/issues/52269
const CODEX_UNCOMPRESSED_MAX_BODY_BYTES = 1024 * 1024;

// Bodies are compressed on worker threads two at a time, or alone above half
// the byte budget. Waiting bodies aren't copied to bytes until their turn.
const MAX_ACTIVE_BYTES = 64 * 1024 * 1024;
const MIN_JOB_BYTES = MAX_ACTIVE_BYTES / 2;

// Each filled output chunk makes the worker wait for the event loop, so zlib's
// 16 KiB default nearly doubles the time a large body takes.
const OUTPUT_CHUNK_BYTES = 1024 * 1024;

type WaitingJob = { bytes: number; start(): void };

let activeBytes = 0;
const waitingJobs: WaitingJob[] = [];

const startWaitingJobs = (): void => {
  let next = waitingJobs[0];
  while (next && activeBytes + next.bytes <= MAX_ACTIVE_BYTES) {
    waitingJobs.shift();
    activeBytes += next.bytes;
    next.start();
    next = waitingJobs[0];
  }
};

const waitForTurn = (bytes: number, signal: AbortSignal): Promise<void> => {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      waitingJobs.splice(waitingJobs.indexOf(job), 1);
      reject(signal.reason as Error);
      startWaitingJobs();
    };
    const job: WaitingJob = {
      bytes,
      start(): void {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    };
    signal.addEventListener("abort", onAbort, { once: true });
    waitingJobs.push(job);
    startWaitingJobs();
  });
};

const compress = async (
  bodyText: string,
  signal: AbortSignal,
  run: (bytes: Uint8Array) => Promise<Uint8Array>
): Promise<Uint8Array<ArrayBuffer>> => {
  const bytes = Math.min(
    Math.max(Buffer.byteLength(bodyText), MIN_JOB_BYTES),
    MAX_ACTIVE_BYTES
  );
  await waitForTurn(bytes, signal);
  try {
    const compressed = await run(new TextEncoder().encode(bodyText));
    return compressed as Uint8Array<ArrayBuffer>;
  } finally {
    activeBytes -= bytes;
    startWaitingJobs();
  }
};

export const encodeCodexRequestBody = async (
  headers: Headers,
  bodyText: string,
  signal: AbortSignal
): Promise<string | Uint8Array<ArrayBuffer>> => {
  if (bodyText.length < CODEX_ZSTD_MIN_BODY_LENGTH) {
    return bodyText;
  }
  headers.set("content-encoding", "zstd");
  // ChatGPT answers some frames with a window over 512 KiB with a bare
  // {"detail":"Bad Request"}. https://github.com/openai/codex/issues/58569
  return compress(bodyText, signal, (bytes) =>
    zstdCompressAsync(bytes, {
      chunkSize: OUTPUT_CHUNK_BYTES,
      params: { [zlibConstants.ZSTD_c_windowLog]: 19 },
    })
  );
};

export const encodeCodexFallbackRequestBody = async (
  headers: Headers,
  bodyText: string,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> => {
  if (Buffer.byteLength(bodyText) <= CODEX_UNCOMPRESSED_MAX_BODY_BYTES) {
    headers.delete("content-encoding");
    return new TextEncoder().encode(bodyText);
  }
  headers.set("content-encoding", "gzip");
  return compress(bodyText, signal, (bytes) =>
    gzipAsync(bytes, { chunkSize: OUTPUT_CHUNK_BYTES })
  );
};
