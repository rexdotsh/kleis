import { expect, test } from "bun:test";

// The scenarios break the app's shared database client, so they get a process
// of their own instead of sharing it with the other test files.
test("the proxy keeps serving known keys while the database is down", () => {
  const result = Bun.spawnSync(
    [process.execPath, "test", "./tests/http/database-outage.scenarios.ts"],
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
}, 60_000);
