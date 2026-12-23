// A model ID also covers its dated snapshots and other "-" suffixes.
// A surface or a Codex feature limit has no known model mapping.
export type LimitScope =
  | { kind: "all" }
  | { kind: "model"; models: string[] }
  | { kind: "unknown" };

export const limitAppliesToModel = (
  scope: LimitScope,
  model: string
): boolean =>
  scope.kind === "all" ||
  (scope.kind === "model" &&
    scope.models.some((id) => model === id || model.startsWith(`${id}-`)));

export const claudeWindowScope = (key: string): LimitScope => {
  switch (key) {
    case "five_hour":
    case "seven_day":
      return { kind: "all" };
    case "seven_day_opus":
      return { kind: "model", models: ["claude-opus"] };
    case "seven_day_sonnet":
      return { kind: "model", models: ["claude-sonnet"] };
    // Claude Code 2.1.337 names the 7d_oi header the "Fable limit".
    case "seven_day_overage_included":
      return { kind: "model", models: ["claude-fable"] };
    default:
      return { kind: "unknown" };
  }
};
