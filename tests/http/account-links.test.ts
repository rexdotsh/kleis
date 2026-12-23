import { expect, test } from "bun:test";

// The routes import a shared database module, so they need a separate process.
test("shareable links renew only their own account or add a new one, once", () => {
  const result = Bun.spawnSync(
    [process.execPath, "test", "./tests/http/account-links.scenarios.ts"],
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
