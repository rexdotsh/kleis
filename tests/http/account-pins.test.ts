import { expect, test } from "bun:test";

// Both admin routers import the process-wide database.
test("account deletion and API key pins stay consistent", () => {
  const result = Bun.spawnSync(
    [process.execPath, "test", "./tests/http/account-pins.scenarios.ts"],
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
