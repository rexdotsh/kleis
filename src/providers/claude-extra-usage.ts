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
  const code = getObjectProperty(error, "details")?.error_code ?? error.code;
  if (reason === "fetch_error" || reason === "org_level_disabled_until")
    return false;
  if (
    code === "extra_usage_fetch_error" ||
    code === "extra_usage_org_level_disabled_until" ||
    code === "extra_usage_out_of_credits"
  )
    return false;

  return (
    code === "extra_usage_required" ||
    (typeof error.message === "string" &&
      /\b(?:(?:extra usage|usage credits) (?:is |are )?required|requires? (?:extra usage|usage credits))\b/i.test(
        error.message
      ))
  );
};
