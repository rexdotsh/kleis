// Compares the Claude Code and Bun versions Kleis emulates with the latest
// Claude Code release, and opens, updates or closes one tracking issue.
// Run with `bun scripts/check-claude-code-version.ts [--dry-run]`.
// Needs GITHUB_REPOSITORY, and GITHUB_TOKEN unless it is a dry run.
import packageJson from "../package.json";
import { EMULATED_CLAUDE_CODE_VERSION } from "../src/providers/proxies/claude-version-response";
import { isObjectRecord } from "../src/utils/object";

const PACKAGE = "@anthropic-ai/claude-code";
const BINARY_PACKAGE = "@anthropic-ai/claude-code-linux-x64";
const ISSUE_MARKER = "<!-- kleis:claude-code-version-check -->";
// The workflow's GITHUB_TOKEN acts as this bot. Anyone can quote the marker,
// so only issues the bot opened are tracked.
const ISSUE_AUTHOR = "github-actions[bot]";

const dryRun = process.argv.includes("--dry-run");
const repository = process.env.GITHUB_REPOSITORY;
const token = process.env.GITHUB_TOKEN;
if (!repository) {
  throw new Error("GITHUB_REPOSITORY is required");
}
if (!token && !dryRun) {
  throw new Error("GITHUB_TOKEN is required unless --dry-run is set");
}

const fetchJson = async (url: string, init?: RequestInit): Promise<unknown> => {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(
      `${init?.method ?? "GET"} ${url} failed: ${response.status} ${await response.text()}`
    );
  }
  return response.json();
};

const exists = async (url: string): Promise<boolean> => {
  const response = await fetch(url, { method: "HEAD" });
  if (response.status === 404) return false;
  if (!response.ok) throw new Error(`HEAD ${url} failed: ${response.status}`);
  return true;
};

const readString = (value: unknown, key: string): string => {
  const field = isObjectRecord(value) ? value[key] : undefined;
  if (typeof field !== "string") {
    throw new Error(`Expected a string ${key}`);
  }
  return field;
};

// The standalone binary embeds Bun, whose version appears in strings such as
// "Bun v1.4.6 (Linux x64)". Scanning the decompressed tar stream finds them
// without writing the ~290MB binary to disk.
const readEmbeddedBunVersion = async (version: string): Promise<string> => {
  const manifest = await fetchJson(
    `https://registry.npmjs.org/${BINARY_PACKAGE}/${version}`
  );
  const tarball = readString(
    isObjectRecord(manifest) ? manifest.dist : null,
    "tarball"
  );
  const response = await fetch(tarball);
  if (!response.ok || !response.body) {
    throw new Error(`GET ${tarball} failed: ${response.status}`);
  }
  // The lookahead skips a version cut off at the end of a chunk; the next
  // scan sees it whole because the tail is carried over.
  const pattern = /Bun v(\d+\.\d+\.\d+)(?=\D)/g;
  const found = new Set<string>();
  const decoder = new TextDecoder("latin1");
  let tail = "";
  for await (const chunk of response.body.pipeThrough(
    new DecompressionStream("gzip")
  )) {
    const text = tail + decoder.decode(chunk, { stream: true });
    for (const match of text.matchAll(pattern)) {
      if (match[1]) found.add(match[1]);
    }
    tail = text.slice(-32);
  }
  const versions = [...found];
  if (versions.length !== 1 || !versions[0]) {
    throw new Error(
      `Expected one Bun version in ${BINARY_PACKAGE}@${version}, found: ${versions.join(", ") || "none"}`
    );
  }
  return versions[0];
};

const emulatedClaudeCode = EMULATED_CLAUDE_CODE_VERSION;
const emulatedBun = /^bun@(\S+)$/.exec(packageJson.packageManager)?.[1];
if (!emulatedBun) {
  throw new Error("Could not read the Bun version from package.json");
}

const latestClaudeCode = readString(
  await fetchJson(`https://registry.npmjs.org/${PACKAGE}/latest`),
  "version"
);
const latestBun = await readEmbeddedBunVersion(latestClaudeCode);
const claudeCodeBehind =
  Bun.semver.order(emulatedClaudeCode, latestClaudeCode) < 0;
// The TLS and HTTP fingerprint only matches with the exact same Bun. Claude
// Code can ship a Bun build before its release, so Kleis can only move to it
// once the Docker image and types are published.
const bunMismatched = emulatedBun !== latestBun;
const bunPublished =
  bunMismatched &&
  (
    await Promise.all([
      exists(
        `https://hub.docker.com/v2/repositories/oven/bun/tags/${latestBun}`
      ),
      exists(`https://registry.npmjs.org/@types/bun/${latestBun}`),
    ])
  ).every(Boolean);

console.info(
  JSON.stringify({
    claudeCode: { emulated: emulatedClaudeCode, latest: latestClaudeCode },
    bun: { emulated: emulatedBun, latest: latestBun, published: bunPublished },
    claudeCodeBehind,
    bunMismatched,
  })
);

const releaseUrl = `https://www.npmjs.com/package/${PACKAGE}/v/${latestClaudeCode}`;
const title = `Claude Code ${latestClaudeCode} is out (Kleis emulates ${emulatedClaudeCode} on Bun ${emulatedBun})`;
const steps = [
  claudeCodeBehind &&
    `- Bump \`CLAUDE_CODE_VERSION\` in \`src/providers/constants.ts\` to ${latestClaudeCode} and check the headers and betas it sends.`,
  bunPublished &&
    `- Set Bun to ${latestBun} in \`package.json#packageManager\`, the \`Dockerfile\` and \`@types/bun\`, and \`x-stainless-runtime-version\` to its \`process.version\`.`,
  bunMismatched &&
    !bunPublished &&
    `- Claude Code ${latestClaudeCode} runs on Bun ${latestBun}, which has no \`oven/bun\` image or \`@types/bun\` release yet. This issue updates once it does.`,
].filter((step): step is string => typeof step === "string");
const body = `${ISSUE_MARKER}
The latest [\`${PACKAGE}\` ${latestClaudeCode}](${releaseUrl}) differs from what Kleis emulates.

| | Kleis | Latest Claude Code |
|---|---|---|
| Claude Code | ${emulatedClaudeCode} | ${latestClaudeCode} |
| Bun | ${emulatedBun} | ${latestBun} |

${steps.join("\n")}

The Claude Code version check workflow updates this issue daily and closes it once Kleis is current.
`;

const github = (path: string, init?: RequestInit) =>
  fetchJson(`https://api.github.com/repos/${repository}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });

const findOpenIssue = async () => {
  for (let page = 1; ; page++) {
    const issues = await github(
      `/issues?state=open&creator=${encodeURIComponent(ISSUE_AUTHOR)}&per_page=100&page=${page}`
    );
    if (!Array.isArray(issues)) {
      throw new Error("Expected a list of issues");
    }
    for (const issue of issues) {
      if (
        isObjectRecord(issue) &&
        !issue.pull_request &&
        typeof issue.number === "number" &&
        typeof issue.body === "string" &&
        issue.body.includes(ISSUE_MARKER)
      ) {
        return {
          number: issue.number,
          title: String(issue.title),
          body: issue.body,
        };
      }
    }
    if (issues.length < 100) {
      return null;
    }
  }
};

const run = async (description: string, action: () => Promise<unknown>) => {
  console.info(`${dryRun ? "[dry run] would " : ""}${description}`);
  if (!dryRun) await action();
};

const existing = await findOpenIssue();
// An unreleased Bun alone isn't actionable, but it is noted while the
// issue is open for another reason.
const stale = claudeCodeBehind || bunPublished;

if (stale) {
  if (!existing) {
    await run(`open an issue: ${title}`, () =>
      github("/issues", {
        method: "POST",
        body: JSON.stringify({ title, body }),
      })
    );
  } else if (existing.title !== title || existing.body !== body) {
    await run(`update issue #${existing.number}: ${title}`, () =>
      github(`/issues/${existing.number}`, {
        method: "PATCH",
        body: JSON.stringify({ title, body }),
      })
    );
  } else {
    console.info(`Issue #${existing.number} is up to date`);
  }
  if (dryRun) console.info(`\n${body}`);
} else if (existing) {
  await run(`close issue #${existing.number}`, async () => {
    await github(`/issues/${existing.number}/comments`, {
      method: "POST",
      body: JSON.stringify({
        body: `Kleis now emulates Claude Code ${emulatedClaudeCode} on Bun ${emulatedBun}.`,
      }),
    });
    await github(`/issues/${existing.number}`, {
      method: "PATCH",
      body: JSON.stringify({ state: "closed", state_reason: "completed" }),
    });
  });
} else {
  const note = bunMismatched ? ` (Bun ${latestBun} isn't released yet)` : "";
  console.info(`Kleis is current${note}; no open issue`);
}
