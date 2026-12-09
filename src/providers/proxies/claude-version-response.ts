import { isObjectRecord } from "../../utils/object";
import { CLAUDE_CLI_USER_AGENT } from "../constants";
import { createProxyResponseHeaders } from "./response";

export const EMULATED_CLAUDE_CODE_VERSION =
  /^claude-cli\/(\S+) /.exec(CLAUDE_CLI_USER_AGENT)?.[1] ?? "unknown";

const VERSION_TOO_OLD = "claude_code_version_too_old";
// Claude Code 2.1.337 matches this message when the error code is missing.
const VERSION_TOO_OLD_MESSAGE =
  /\bClaude Code (?:\S+ does not support this model; version (\S+) or newer is required|\S+ is older than the minimum version required by your organization's policy|(\S+) or later is required for your organization)/;

export const rewriteClaudeVersionTooOldResponse = (
  response: Response,
  errorPayload: unknown
): Response | null => {
  const payload = isObjectRecord(errorPayload) ? errorPayload : null;
  const error = isObjectRecord(payload?.error) ? payload.error : null;
  const details = isObjectRecord(error?.details) ? error.details : null;
  const match = VERSION_TOO_OLD_MESSAGE.exec(
    typeof error?.message === "string" ? error.message : ""
  );
  if (
    details?.error_code !== VERSION_TOO_OLD &&
    !(response.status === 400 && match)
  ) {
    return null;
  }

  const requiredVersion = match?.[1] ?? match?.[2];
  const requirement = requiredVersion
    ? ` (${requiredVersion} or newer is required)`
    : "";
  const headers = createProxyResponseHeaders(response.headers);
  headers.set("content-type", "application/json");
  response.body?.cancel().catch(() => undefined);
  return Response.json(
    {
      type: "error",
      error: {
        type:
          typeof error?.type === "string"
            ? error.type
            : "invalid_request_error",
        message: `Anthropic rejected the Claude Code version Kleis emulates, ${EMULATED_CLAUDE_CODE_VERSION}, as too old${requirement}. Update Kleis, or bump CLAUDE_CODE_VERSION in src/providers/constants.ts and redeploy.`,
        details: { error_code: VERSION_TOO_OLD },
      },
    },
    { status: response.status, headers }
  );
};
