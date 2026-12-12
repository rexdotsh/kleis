import { getObjectProperty } from "../utils/object";

// A feature can require paid usage even with subscription quota left. A
// rejected window or disabled overage alone doesn't prove that requirement.
export const requiresClaudeExtraUsage = (
  headers: Headers,
  errorPayload: unknown
): boolean => {
  const error = getObjectProperty(errorPayload, "error");
  if (!error) return false;
  const reason = headers.get(
    "anthropic-ratelimit-unified-overage-disabled-reason"
  );
  const code = getObjectProperty(error, "details")?.error_code;
  // A plan reset can help when credits ran out, even if the message says
  // credits are required.
  if (
    reason === "fetch_error" ||
    reason === "org_level_disabled_until" ||
    reason === "out_of_credits" ||
    code === "extra_usage_out_of_credits"
  )
    return false;

  return (
    code === "credits_required" ||
    (typeof error.message === "string" &&
      /\b(?:(?:extra usage|usage credits) (?:is |are )?required|requires? (?:extra usage|usage credits))\b/i.test(
        error.message
      ))
  );
};
