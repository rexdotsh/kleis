import { isObjectRecord, type JsonObject, withField } from "../../utils/object";
import { CLAUDE_TOOL_PREFIX } from "../constants";

// Claude Code's tool name limit.
const MAX_TOOL_NAME_LENGTH = 64;
const DIGEST_LENGTH = 16;

// Upstream name -> client name for every custom tool name in the request.
export type ClaudeToolNames = ReadonlyMap<string, string>;

// Upstream names carry Claude Code's mcp_ prefix, as in
// https://github.com/anomalyco/opencode-anthropic-auth/blob/d5a1ab46ac58c93d0edf5c9eea46f3e72981f1fd/index.mjs#L214-L239
// The name alone decides the result, so a tool keeps its upstream name across
// turns. Lowercase-initial names get `mcp_` + an uppercase letter and all
// others `mcp__`, and only digest-suffixed names reach the length limit.
const toUpstreamToolName = (name: string): string => {
  const upstream = /^[a-z]/u.test(name)
    ? `${CLAUDE_TOOL_PREFIX}${name.charAt(0).toUpperCase()}${name.slice(1)}`
    : `${CLAUDE_TOOL_PREFIX}_${name}`;
  if (upstream.length < MAX_TOOL_NAME_LENGTH) {
    return upstream;
  }

  const digest = new Bun.CryptoHasher("sha256")
    .update(name)
    .digest("hex")
    .slice(0, DIGEST_LENGTH);
  return `${upstream.slice(0, MAX_TOOL_NAME_LENGTH - DIGEST_LENGTH - 1)}_${digest}`;
};

// Anthropic-defined tools (web_search, bash, computer, ...) keep their names.
const isFixedNameTool = (tool: JsonObject): boolean =>
  typeof tool.type === "string" && tool.type !== "custom";

const mapList = (value: unknown, map: (item: unknown) => unknown): unknown =>
  Array.isArray(value) ? value.map(map) : value;

export const mapClaudeRequestToolNames = (
  payload: unknown
): { payload: unknown; toolNames: ClaudeToolNames } => {
  const toolNames = new Map<string, string>();
  if (!isObjectRecord(payload)) {
    return { payload, toolNames };
  }

  const fixedNames = new Set<string>();

  const rename = (record: JsonObject, key: string): JsonObject => {
    const name = record[key];
    if (typeof name !== "string" || fixedNames.has(name)) {
      return record;
    }
    const upstream = toUpstreamToolName(name);
    const existing = toolNames.get(upstream);
    if (existing !== undefined && existing !== name) {
      throw new Error(
        `Tools "${existing}" and "${name}" map to the same upstream name`
      );
    }
    toolNames.set(upstream, name);
    return withField(record, key, upstream);
  };

  // Process definitions in transcript order so a later redefinition can't
  // change the names in an already cached prefix.
  const mapTool = (tool: unknown): unknown => {
    if (!isObjectRecord(tool) || typeof tool.name !== "string") {
      return tool;
    }
    if (isFixedNameTool(tool)) {
      fixedNames.add(tool.name);
      return tool;
    }
    fixedNames.delete(tool.name);
    return rename(tool, "name");
  };

  const mapToolChange = (block: JsonObject): JsonObject => {
    const { tool } = block;
    if (!isObjectRecord(tool)) {
      return block;
    }
    if (tool.type === "tool_reference") {
      return withField(block, "tool", rename(tool, "name"));
    }
    if (block.type === "tool_addition" && tool.type === "tool_definition") {
      return withField(
        block,
        "tool",
        withField(tool, "definition", mapTool(tool.definition))
      );
    }
    return block;
  };

  const mapToolResultItem = (item: unknown): unknown =>
    isObjectRecord(item) && item.type === "tool_reference"
      ? rename(item, "tool_name")
      : item;

  const mapBlock = (block: unknown): unknown => {
    if (!isObjectRecord(block)) {
      return block;
    }
    if (block.type === "tool_addition" || block.type === "tool_removal") {
      return mapToolChange(block);
    }
    // Toolset members (browser, computer) keep their fixed names.
    if (block.type === "tool_use" && typeof block.toolset_name !== "string") {
      return rename(block, "name");
    }
    if (block.type === "tool_result") {
      return withField(
        block,
        "content",
        mapList(block.content, mapToolResultItem)
      );
    }
    return block;
  };

  const mapMessage = (message: unknown): unknown =>
    isObjectRecord(message)
      ? withField(message, "content", mapList(message.content, mapBlock))
      : message;

  const tools = mapList(payload.tools, mapTool);
  const messages = mapList(payload.messages, mapMessage);
  const toolChoice =
    isObjectRecord(payload.tool_choice) && payload.tool_choice.type === "tool"
      ? rename(payload.tool_choice, "name")
      : payload.tool_choice;

  let mapped = withField(payload, "tools", tools);
  mapped = withField(mapped, "tool_choice", toolChoice);
  mapped = withField(mapped, "messages", messages);
  return { payload: mapped, toolNames };
};
