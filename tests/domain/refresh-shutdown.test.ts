import { expect, test } from "bun:test";

// Imports the whole app and drains it, so it needs a separate process.
test("a draining process saves a running refresh and starts no other", () => {
  const result = Bun.spawnSync(
    [process.execPath, "test", "./tests/domain/refresh-shutdown.scenarios.ts"],
    {
      env: {
        ...process.env,
        TURSO_CONNECTION_URL: ":memory:",
        TURSO_AUTH_TOKEN: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  expect({ exitCode: result.exitCode, output }).toMatchObject({ exitCode: 0 });
});
