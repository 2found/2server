import { expect,test } from "bun:test";
import { chmod,mkdir,mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withProbe } from "../src/modules/apps/application/deploy";
import { resolveEnv } from "../src/modules/apps/application/environment";
import { deployScript,previousScript,rollbackScript } from "../src/modules/apps/infrastructure/runtime";
import { readConfig } from "../src/modules/config/infrastructure/file";
import { CliError } from "../src/shared/domain/errors";

test("missing and multiline secret values fail before deployment", async () => {
  const c = await readConfig(
    new URL("../examples/server.json", import.meta.url).pathname,
  );
  c.apps[0].secrets = {
    TOKEN: { provider: "env", key: "TWO_SERVER_TEST_SECRET" },
  };
  delete process.env.TWO_SERVER_TEST_SECRET;
  await expect(resolveEnv(c.apps[0])).rejects.toThrow("missing or multiline");
  process.env.TWO_SERVER_TEST_SECRET = "a\nb";
  await expect(resolveEnv(c.apps[0])).rejects.toThrow("missing or multiline");
  process.env.TWO_SERVER_TEST_SECRET = "value$literal";
  expect(await resolveEnv(c.apps[0])).toBe("TOKEN=value$literal\n");
  delete process.env.TWO_SERVER_TEST_SECRET;
});
for (const scenario of [
  "unhealthy-service",
  "bad-reload",
  "redirect-service",
  "healthy-service",
  "unhealthy-worker",
  "healthy-worker",
  "healthy-two-replicas",
  "unhealthy-second-replica",
  "scale-to-zero",
])
  test(`deployment transaction: ${scenario}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "2server-app-"));
    try {
      const c = await readConfig(
        new URL("../examples/server.json", import.meta.url).pathname,
      );
      const a = c.apps[0];
      a.kind = scenario.includes("worker") ? "worker" : "service";
      a.replicas =
        scenario === "scale-to-zero" ? 0 : scenario.includes("replica") ? 2 : 1;
      for (const p of ["bin", "apps/app/releases/test", "edge/apps"])
        await mkdir(join(root, p), { recursive: true });
      await Bun.write(join(root, "apps/app/current"), "blue");
      await Bun.write(
        join(root, "apps/app/blue.json"),
        JSON.stringify({ ...a, replicas: 1 }),
      );
      await Bun.write(
        join(root, "apps/app/releases/test/app.json"),
        JSON.stringify(a),
      );
      await Bun.write(
        join(root, "apps/app/releases/test/app.env"),
        "TEST=value",
      );
      await Bun.write(
        join(root, "edge/apps/app.caddy"),
        "(up_two_app) { reverse_proxy two-my-server-app-blue:8080 }\n",
      );
      const docker = `#!/bin/bash
printf '%s\\n' "$*" >> '${root}/calls'
case "$*" in
  *'io.2server.owner'*) echo my-server; exit 0;;
  'image inspect '*) echo CMD; exit 0;;
  *'{{.State.Health.Status}}'*) ${scenario === "unhealthy-worker" ? "echo unhealthy" : "echo healthy"}; exit 0;;
  'run --rm '*) ${scenario === "unhealthy-service" ? "exit 1" : scenario === "unhealthy-second-replica" ? '[[ "$*" != *app-green-2* ]] || exit 1; echo 200; exit 0' : scenario === "redirect-service" ? "echo 302; exit 0" : "echo 200; exit 0"};;
  *'caddy reload'*) ${scenario === "bad-reload" ? "exit 1" : "exit 0"};;
esac
exit 0
`;
      await Bun.write(join(root, "bin/docker"), docker);
      await chmod(join(root, "bin/docker"), 0o755);
      await Bun.write(join(root, "bin/sleep"), "#!/bin/bash\nexit 0\n");
      await chmod(join(root, "bin/sleep"), 0o755);
      const script = deployScript(c, a, "test")
        .replaceAll("/opt/2server", root)
        .replaceAll("/var/lock/", `${root}/`);
      const p = Bun.spawn(["bash", "-se"], {
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
        stdin: new Blob(['sleep() { SECONDS=$((SECONDS + $1)); }\n'+script]),
        stdout: "pipe",
        stderr: "pipe",
      });
      await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      const code = await p.exited;
      const success =
        scenario.startsWith("healthy-") || scenario === "scale-to-zero";
      expect(code === 0).toBe(success);
      expect(
        (await Bun.file(join(root, "apps/app/current")).text()).trim(),
      ).toBe(success ? "green" : "blue");
      // A service drains and stops its old generation in the background.
      if (scenario === "healthy-service")
        for (let n = 0; n < 40 && !(await Bun.file(join(root, "calls")).text()).includes("stop -t 60 two-my-server-app-blue"); n++)
          await Bun.sleep(50);
      const calls = await Bun.file(join(root, "calls")).text();
      if (
        scenario === "bad-reload" ||
        (scenario.startsWith("unhealthy-") && a.kind === "service")
      ) {
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain("app-blue");
        expect(calls).not.toContain("stop -t 60 two-my-server-app-blue");
      }
      if (scenario === "unhealthy-worker")
        expect(calls).toContain("start two-my-server-app-blue");
      if (scenario === "scale-to-zero") {
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain('respond "Service scaled to zero" 503');
        expect(calls).not.toContain("run -d");
      }
      if (scenario === "healthy-two-replicas")
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain("app-green:8080 two-my-server-app-green-2:8080");
      if (scenario === "healthy-service")
        expect(calls.indexOf("caddy reload")).toBeLessThan(
          calls.indexOf("stop -t 60 two-my-server-app-blue"),
        );
      if (scenario === "healthy-worker")
        expect(calls.indexOf("stop -t 60 two-my-server-app-blue")).toBeLessThan(
          calls.indexOf("run -d"),
        );

      if (scenario === "scale-to-zero") {
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain('respond "Service scaled to zero" 503');
        expect(calls).not.toContain("run -d");
      }
      if (scenario === "healthy-two-replicas")
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain("app-green:8080 two-my-server-app-green-2:8080");
      if (scenario === "healthy-service") {
        const prior = { ...a, port: 9000 };
        const previous = JSON.stringify(prior);
        await Bun.write(join(root, "apps/app/blue.json"), previous);
        const script = rollbackScript(c, a, prior, previous)
          .replaceAll("/opt/2server", root)
          .replaceAll("/var/lock/", `${root}/`);
        const rollback = Bun.spawn(["bash", "-se"], {
          env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
          stdin: new Blob([script]),
          stdout: "pipe",
          stderr: "pipe",
        });
        await Promise.all([
          new Response(rollback.stdout).text(),
          new Response(rollback.stderr).text(),
        ]);
        expect(await rollback.exited).toBe(0);
        expect(
          (await Bun.file(join(root, "apps/app/current")).text()).trim(),
        ).toBe("blue");
        expect(
          await Bun.file(join(root, "edge/apps/app.caddy")).text(),
        ).toContain("app-blue:9000");
        expect(await Bun.file(join(root, "calls")).text()).toContain(
          "http://two-my-server-app-blue:9000/healthz",
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000); // runs a real bash rollout; a busy machine needs more than 5 s

for (const fail of [false, true])
  test(`rollback restores saved replica count and port; unhealthy replica=${fail}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "two-rollback-"));
    try {
      const c = await readConfig(
        new URL("../examples/server.json", import.meta.url).pathname,
      );
      const a = c.apps[0],
        prior = { ...a, port: 9090, replicas: 2 };
      for (const path of ["bin", "apps/app", "edge/apps"])
        await mkdir(join(root, path), { recursive: true });
      for (const [file, content] of Object.entries({
        current: "green",
        previous: "blue",
        "blue.json": JSON.stringify(prior),
        "green.json": JSON.stringify(a),
      }))
        await Bun.write(join(root, "apps/app", file), content);
      await Bun.write(
        join(root, "edge/apps/app.caddy"),
        "original green upstream",
      );
      await Bun.write(
        join(root, "bin/docker"),
        `#!/bin/bash
printf '%s\\n' "$*" >> '${root}/calls'
${fail ? 'if [[ "$*" == "run --rm "* && "$*" == *app-blue-2:9090* ]]; then exit 1; fi' : ""}
if [[ "$*" == "run --rm "* ]]; then echo 200; fi
exit 0
`,
      );
      await Bun.write(join(root, "bin/sleep"), "#!/bin/bash\nexit 0\n");
      for (const n of ["docker", "sleep"])
        await chmod(join(root, "bin", n), 0o755);
      const script = rollbackScript(c, a, prior, JSON.stringify(prior))
        .replaceAll("/opt/2server", root)
        .replaceAll("/var/lock/", `${root}/`);
      const p = Bun.spawn(["bash", "-se"], {
        env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
        stdin: new Blob([script]),
        stdout: "pipe",
        stderr: "pipe",
      });
      await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      expect(await p.exited).toBe(fail ? 1 : 0);
      expect(
        (await Bun.file(join(root, "apps/app/current")).text()).trim(),
      ).toBe(fail ? "green" : "blue");
      const snippet = await Bun.file(join(root, "edge/apps/app.caddy")).text();
      expect(snippet).toContain(
        fail
          ? "original green upstream"
          : "app-blue:9090 two-my-server-app-blue-2:9090",
      );
      if (fail)
        expect(await Bun.file(join(root, "calls")).text()).toContain(
          "start two-my-server-app-green",
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("a rollback finds the previous release only while its containers exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "two-previous-"));
  try {
    const c = await readConfig(new URL("../examples/server.json", import.meta.url).pathname);
    const a = c.apps[0], saved = JSON.stringify({ ...a, replicas: 2 });
    for (const path of ["bin", "apps/app"]) await mkdir(join(root, path), { recursive: true });
    // `docker inspect NAME` succeeds for the names in the file `held`.
    await Bun.write(join(root, "bin/docker"), `#!/bin/bash\n[ "$1" = inspect ] && grep -qx -- "$2" '${root}/held'\n`);
    await chmod(join(root, "bin/docker"), 0o755);
    const previous = async (files: Record<string, string>, held: string[]) => {
      await rm(join(root, "apps/app"), { recursive: true });
      for (const [file, content] of Object.entries(files)) await Bun.write(join(root, "apps/app", file), content);
      await mkdir(join(root, "apps/app"), { recursive: true });
      await Bun.write(join(root, "held"), held.map(n => `${n}\n`).join(""));
      const p = Bun.spawn(["bash", "-se"], { env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}` },
        stdin: new Blob([previousScript(c, a).replaceAll("/opt/2server", root)]), stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      expect([await p.exited, err]).toEqual([0, ""]);
      return out;
    };
    const both = ["two-my-server-app-blue", "two-my-server-app-blue-2"], twice = { current: "green\n", previous: "blue\n", "blue.json": saved };
    expect(await previous(twice, both)).toBe(saved);
    expect(await previous(twice, both.slice(1))).toBe(""); // A failed release removed it.
    expect(await previous({ current: "blue\n", previous: "\n", "blue.json": saved }, both)).toBe(""); // Released once.
    expect(await previous({}, [])).toBe("");
    expect(await previous({ ...twice, "blue.json": JSON.stringify({ ...a, replicas: 0 }) }, [])).not.toBe(""); // Scaled to zero.
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed release says which port and path were probed", () => {
  const app = { kind: "service", port: 8080, healthPath: "/healthz" } as const;
  const failed = new CliError("E_ROLLOUT_UNHEALTHY", "Candidate failed health check", { hint: "Check the port.", details: { hiddenLogLines: 2 } });
  const shown = withProbe(app, failed) as CliError;
  expect([shown.code, shown.message, shown.options.details]).toEqual([failed.code, failed.message, { hiddenLogLines: 2 }]);
  expect(shown.options.hint).toBe("The check needs a 2xx answer at port 8080, path /healthz. Check the port.");
  expect(withProbe({ ...app, kind: "worker" }, failed)).toBe(failed);
  const other = new Error("ssh failed");
  expect(withProbe(app, other)).toBe(other);
});
