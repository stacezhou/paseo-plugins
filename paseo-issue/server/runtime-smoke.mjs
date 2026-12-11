import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function run(cmd, args, env = process.env, timeout = 90_000) {
  const { stdout, stderr } = await exec(cmd, args, { env, timeout, maxBuffer: 4 * 1024 * 1024 });
  return { stdout: stdout.trim(), stderr: stderr.trim() };
}

async function main() {
  const tempRoot = await mkdtemp(join(tmpdir(), "paseo-issue-smoke-"));
  const home = join(tempRoot, "home");
  const repo = join(tempRoot, "repo");
  const cleanEnv = { ...process.env, PASEO_HOME: home };
  for (const key of Object.keys(cleanEnv)) {
    if (/^PASEO_(AGENT|WORKSPACE|PARENT|CALLER)(_|$)/.test(key) || key === "PASEO_HOST" || key === "PASEO_LISTEN") {
      delete cleanEnv[key];
    }
  }

  let daemonStarted = false;
  try {
    await run("git", ["init", "-b", "main", repo]);
    await writeFile(join(repo, "README.md"), "paseo-issue smoke\n", "utf8");
    await run("git", ["-C", repo, "add", "."]);
    await run("git", ["-C", repo, "-c", "user.name=Smoke", "-c", "user.email=smoke@test", "commit", "-m", "init"]);

    await mkdir(home, { recursive: true });
    // Avoid shadowing a desktop daemon already bound to the default port.
    const reservation = createServer();
    await new Promise((resolve, reject) => {
      reservation.once("error", reject);
      reservation.listen(0, "127.0.0.1", resolve);
    });
    const port = reservation.address().port;
    await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
    await writeFile(join(home, "config.json"), JSON.stringify({
      pluginsEnabled: true,
      daemon: { listen: `127.0.0.1:${port}` },
    }, null, 2), "utf8");
    await run("paseo", ["--home", home, "daemon", "start", "--timeout", "60"], cleanEnv);
    daemonStarted = true;

    // Copy plugin WITHOUT node_modules to simulate a fresh GitHub install on another host!
    const cleanPluginDir = join(tempRoot, "paseo-issue-clean");
    await cp(pluginDir, cleanPluginDir, {
      recursive: true,
      filter: (src) => !src.includes("/node_modules") && !src.includes("\\node_modules"),
    });

    const installed = await run("paseo", ["--home", home, "plugin", "install", cleanPluginDir, "--json"], cleanEnv);
    assert.ok(installed.stdout.length > 0, "Expected JSON response from plugin install");

    const listed = JSON.parse((await run("paseo", ["--home", home, "plugin", "ls", "paseo-issue", "--json"], cleanEnv)).stdout);
    const entry = Array.isArray(listed) ? listed.find((p) => p.id === "paseo-issue") : listed;
    assert.equal(entry?.status, "running", `Expected running plugin, got: ${JSON.stringify(entry)}`);
    assert.ok(!entry?.error, `Unexpected plugin error: ${entry?.error}`);

    await run("paseo", ["--home", home, "plugin", "reload", "paseo-issue"], cleanEnv);
    const afterReload = JSON.parse((await run("paseo", ["--home", home, "plugin", "ls", "paseo-issue", "--json"], cleanEnv)).stdout);
    const reloaded = Array.isArray(afterReload) ? afterReload.find((p) => p.id === "paseo-issue") : afterReload;
    assert.equal(reloaded?.status, "running", `Expected running after reload, got: ${JSON.stringify(reloaded)}`);

    const logs = (await run("paseo", ["--home", home, "plugin", "logs", "paseo-issue"], cleanEnv)).stdout;
    assert.match(logs, /Plugin ready/);
    assert.doesNotMatch(logs, /stderr/i);

    console.log(
      JSON.stringify(
        {
          result: "passed",
          plugin: "paseo-issue",
          checks: [
            "isolated paseo daemon boot",
            "clean checkout without node_modules",
            "client + server bundle compilation",
            "plugin install & ready",
            "plugin hot reload",
            "clean plugin logs",
          ],
        },
        null,
        2,
      ),
    );
  } finally {
    if (daemonStarted) {
      await run("paseo", ["--home", home, "daemon", "stop"], cleanEnv, 20_000).catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

await main();
