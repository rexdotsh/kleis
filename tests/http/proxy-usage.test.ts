import { expect, test } from "bun:test";

// Each process gets its own database and transport configuration.
test.each(["proxy-usage", "codex-websocket-usage", "proxy-affinity"])(
  "%s records each request and its tokens once",
  (scenario) => {
    const result = Bun.spawnSync(
      [process.execPath, "test", `./tests/http/${scenario}.scenarios.ts`],
      {
        env: {
          ...process.env,
          TURSO_CONNECTION_URL: ":memory:",
          TURSO_AUTH_TOKEN: "",
          CODEX_WEBSOCKET_ENABLED: String(scenario === "codex-websocket-usage"),
        },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const output = `${result.stdout.toString()}${result.stderr.toString()}`;

    expect({ exitCode: result.exitCode, output }).toMatchObject({
      exitCode: 0,
    });
  },
  60_000
);
