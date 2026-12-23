import { promisify } from "node:util";
import { constants as zlibConstants, gzip, zstdCompress } from "node:zlib";

const gzipAsync = promisify(gzip);
const zstdCompressAsync = promisify(zstdCompress);

const CODEX_ZSTD_MIN_BODY_LENGTH = 256 * 1024;
// Uncompressed bodies over 1 MiB have been answered with an Envoy 503.
// https://github.com/anomalyco/opencode/issues/52269
const CODEX_UNCOMPRESSED_MAX_BODY_BYTES = 1024 * 1024;

// Bodies are compressed on worker threads two at a time, or alone above half
// the byte budget. Waiting requests aren't serialized until their turn.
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

const runInTurn = async <T>(
  estimatedBytes: number,
  signal: AbortSignal,
  run: () => Promise<T>
): Promise<T> => {
  const bytes = Math.min(
    Math.max(estimatedBytes, MIN_JOB_BYTES),
    MAX_ACTIVE_BYTES
  );
  await waitForTurn(bytes, signal);
  try {
    return await run();
  } finally {
    activeBytes -= bytes;
    startWaitingJobs();
  }
};

export const encodeCodexRequestBody = async (input: {
  headers: Headers;
  originalText: string;
  readBodyText: () => string;
  signal: AbortSignal;
}): Promise<string | Uint8Array<ArrayBuffer>> => {
  const { headers, originalText, readBodyText, signal } = input;
  if (originalText.length < CODEX_ZSTD_MIN_BODY_LENGTH) {
    const bodyText = readBodyText();
    if (bodyText.length < CODEX_ZSTD_MIN_BODY_LENGTH) {
      return bodyText;
    }
  }
  return runInTurn(Buffer.byteLength(originalText), signal, async () => {
    const bodyText = readBodyText();
    if (bodyText.length < CODEX_ZSTD_MIN_BODY_LENGTH) {
      return bodyText;
    }
    headers.set("content-encoding", "zstd");
    const frame = await zstdCompressAsync(new TextEncoder().encode(bodyText), {
      chunkSize: OUTPUT_CHUNK_BYTES,
      // ChatGPT answers some frames with a window over 512 KiB with a bare
      // {"detail":"Bad Request"}. https://github.com/openai/codex/issues/58569
      params: { [zlibConstants.ZSTD_c_windowLog]: 19 },
    });
    return frame as Uint8Array<ArrayBuffer>;
  });
};

export const encodeCodexFallbackRequestBody = async (
  headers: Headers,
  bodyText: string,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> => {
  const bodyBytes = Buffer.byteLength(bodyText);
  if (bodyBytes <= CODEX_UNCOMPRESSED_MAX_BODY_BYTES) {
    headers.delete("content-encoding");
    return new TextEncoder().encode(bodyText);
  }
  headers.set("content-encoding", "gzip");
  return runInTurn(bodyBytes, signal, async () => {
    const compressed = await gzipAsync(new TextEncoder().encode(bodyText), {
      chunkSize: OUTPUT_CHUNK_BYTES,
    });
    return compressed as Uint8Array<ArrayBuffer>;
  });
};
