import { expect, test } from "bun:test";

// Stopping refreshes lasts for the rest of the process.
test("shutdown saves a refresh that spent its token and starts no other", () => {
  const result = Bun.spawnSync(
    [process.execPath, "test", "./tests/domain/refresh-shutdown.scenarios.ts"],
    { stdout: "pipe", stderr: "pipe" }
  );
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;
  expect({ exitCode: result.exitCode, output }).toMatchObject({ exitCode: 0 });
});
