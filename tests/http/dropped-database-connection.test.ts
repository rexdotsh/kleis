import { expect, test } from "bun:test";

// The scenarios point the app's shared database module at a fake Turso server,
// so they get a process of their own.
test("a dropped Turso connection only repeats reads", () => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "./tests/http/dropped-database-connection.scenarios.ts",
    ],
    { env: process.env, stdout: "pipe", stderr: "pipe" }
  );
  const output = `${result.stdout.toString()}${result.stderr.toString()}`;

  expect({ exitCode: result.exitCode, output }).toMatchObject({ exitCode: 0 });
}, 60_000);
