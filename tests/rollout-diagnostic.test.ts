import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { candidateReport } from "../src/modules/apps/infrastructure/workload";
import { failureCause } from "../src/shared/infrastructure/causes";
import { registerSecrets } from "../src/shared/infrastructure/redact";
import { rolloutDiagnoseScript } from "../src/modules/extensions/application/stateful";

// A failed `compose up --wait` must say why without carrying credentials into
// terminal output, CI logs or an error report.
test("rollout diagnostic keeps the reason and drops credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "two-rollout-"));
  try {
    const bin = join(root, "bin");
    const composeLog = join(root, "compose.log");
    const diagnostic = join(root, "diagnostic.txt");
    await mkdir(bin);
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh
case "$*" in
  *logs*) printf '%s\\n' 'start failed postgres://bob:swordfish@db/y' 'password=abc' 'config: database_url requires sslmode=require' ;;
  *health:*) echo 'health: unhealthy failing: 4' ;;
  *container:*) echo 'container: /two-x state: exited exit: 1 oom: false' ;;
esac
`,
    );
    await chmod(join(bin, "docker"), 0o755);
    await writeFile(
      composeLog,
      [
        "Error response from daemon: pull access denied for postgres://alice:hunter2@db/x",
        "Authorization: Bearer abc",
        "Container two-x  Error",
        "database_url requires sslmode=require outside loopback",
      ].join("\n"),
    );
    const script = `container=${JSON.stringify("two-x")}
${rolloutDiagnoseScript("two-x", composeLog, diagnostic)}
false
diagnose
cat ${JSON.stringify(diagnostic)}`;
    const proc = Bun.spawn(["bash", "-c", script], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    await proc.exited;
    const output = await new Response(proc.stdout).text();
    expect(output).toContain("compose up failed (exit 1)");
    expect(output).toContain("container: /two-x state: exited exit: 1 oom: false");
    expect(output).toContain("health: unhealthy failing: 4");
    expect(output).toContain("Container two-x  Error");
    expect(output).toContain("database_url requires sslmode=require outside loopback");
    expect(output).toContain("postgres://***@db/x");
    expect(output).toContain("postgres://***@db/y");
    expect(output).not.toContain("hunter2");
    expect(output).not.toContain("swordfish");
    expect(output).not.toContain("alice:");
    expect(output).not.toContain("bob:");
    expect(output).not.toContain("Bearer abc");
    expect(output).not.toContain("password=abc");
    expect(await readFile(diagnostic, "utf8")).toBe(output);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed App candidate reports its state and last lines, and the ERR trap runs once, after it", async () => {
  const script = (logs: string) => `set -Eeuo pipefail
docker() { if [ "$1" = inspect ]; then echo 'container exited, exit code 1, restarts 3'; else ${logs}; fi; }
new=web
trap 'echo trap >&2; exit 7' ERR
{ ${candidateReport("$new")}; } >&2
false`;
  const run = async (logs: string) => {
    const p = Bun.spawn(["bash", "-c", script(logs)], { stdout: "pipe", stderr: "pipe" });
    return [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  };
  expect(await run("echo 'chown failed' >&2; echo 'db password is x'")).toEqual(["", "| container exited, exit code 1, restarts 3\n| chown failed\n| 1 log line mentioning a password, token or secret not shown. The failed container is removed; to read the full log, run the image with the same settings elsewhere.\ntrap\n", 7]);
  // No line left, or no container at all: the rollout still ends as before.
  expect(await run("return 1")).toEqual(["", "| container exited, exit code 1, restarts 3\ntrap\n", 7]);
  const long = await run("printf '%05000d\\n' 0; echo short");
  expect(long[1]).toContain("| (a line of 5000 characters is left out)\n| short\n");
  // 266 characters and then a token: the VM sends the line whole.
  expect((await run("printf '%0266dtok_abcdefghijklmnopqrstuvwxyz012345\\n' 0"))[1]).toContain("tok_abcdefghijklmnopqrstuvwxyz012345\n");
  // What may carry an unknown secret is counted, not quoted.
  const auth = (await run(`echo 'FATAL: password authentication failed for user "shop"'; echo 'JWT_SECRET is not set'; echo bye`))[1];
  expect(auth).not.toContain("authentication failed");
  expect(auth).not.toContain("JWT_SECRET");
  expect(auth).toContain("| bye\n| 2 log lines mentioning a password, token or secret not shown. The failed container is removed;");
  const words = ["Incorrect API key provided: V", "API key V rejected", "apikey V", "X-Api-Key: V", "passwd V", "passphrase V", "PWD=V", "DB_PASS=V", "bad credentials V", "signing key V", "AWS access key V", "Set-Cookie: V"];
  const named = (await run(words.map(w => `echo '${w.replace("V", "zq7Xv41Lm")}'`).join("; ")))[1];
  expect(named).not.toContain("zq7Xv41Lm");
  expect(named).toContain(`| ${words.length} log lines mentioning`);
  expect((await run("echo fine"))[1]).not.toContain("not shown");
  // A secret with the same words must not hide 2server's own lines.
  registerSecrets(["my-password, token or secret", "container-exited, exit code 1", "characters is left"]);
  const failed = failureCause(["ssh", "root@vm.example", "sudo"], 1, `Candidate failed health check; restoring previous generation\n${auth}`);
  expect(failed.code).toBe("E_ROLLOUT_UNHEALTHY");
  expect(failed.message).toContain("2 log lines mentioning");
  expect(failed.message).toContain("| container exited, exit code 1, restarts 3\n");
  expect(failed.options.details).toEqual({ hiddenLogLines: 2 });
});
