import { randomInt } from "node:crypto";

import { logWarn } from "../../utils/log";
import { isObjectRecord } from "../../utils/object";
import { readUpstreamErrorPayload } from "./upstream-error";

// Claude Code 2.1.337 gzips api.anthropic.com bodies of 4096 or more UTF-16
// units through Bun's fetch `compress` option, after appending a newline and
// 0-256 random spaces or tabs to the JSON.
const GZIP_MIN_BODY_LENGTH = 4096;
const JSON_PARSE_ERRORS = [
  "The request body is not valid JSON",
  "Failed to parse request: could not parse request body as JSON",
];

// Like Claude Code, one rejection turns gzip off for the rest of the process.
let gzipRejected = false;

export const resetClaudeGzipForTests = (): void => {
  gzipRejected = false;
};

const padGzipBody = (bodyText: string): string =>
  `${bodyText}\n${Array.from({ length: randomInt(257) }, () =>
    Math.random() < 0.5 ? " " : "\t"
  ).join("")}`;

// Something between Kleis and Anthropic rejected the gzipped body, or
// Anthropic couldn't parse it. Neither ran the request, so a resend can't
// spend twice.
const isGzipRejection = async (response: Response): Promise<boolean> => {
  if (![400, 403, 415].includes(response.status)) {
    return false;
  }
  const fromAnthropic =
    (response.headers.get("request-id")?.startsWith("req_") ?? false) ||
    response.headers.has("cf-ray");
  if (!fromAnthropic) {
    return true;
  }
  if (response.status !== 400) {
    return false;
  }
  if (response.headers.get("x-frame-refusal") === "body_not_json") {
    return true;
  }
  const payload = await readUpstreamErrorPayload(response);
  const message =
    isObjectRecord(payload) && isObjectRecord(payload.error)
      ? payload.error.message
      : null;
  return (
    typeof message === "string" &&
    JSON_PARSE_ERRORS.some((prefix) => message.startsWith(prefix))
  );
};

export const sendClaudeRequestBody = async (
  bodyText: string,
  send: (body: string, compress: "gzip" | undefined) => Promise<Response>
): Promise<Response> => {
  if (gzipRejected || bodyText.length < GZIP_MIN_BODY_LENGTH) {
    return send(bodyText, undefined);
  }
  const response = await send(padGzipBody(bodyText), "gzip");
  if (!(await isGzipRejection(response))) {
    return response;
  }
  gzipRejected = true;
  await response.body?.cancel().catch(() => undefined);
  const retryResponse = await send(bodyText, undefined);
  logWarn("claude_gzip_rejected_retry", {
    status: response.status,
    retryStatus: retryResponse.status,
  });
  return retryResponse;
};
