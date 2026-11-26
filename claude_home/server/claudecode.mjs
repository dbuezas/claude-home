// Claude Code version: the image's copy, or one installed from the web UI.
// The single source of truth is the `current` link in DIR: when it points to an installed version, that
// version runs; when it is missing, the image's copy runs. Installs go to DIR (persistent, owned by root,
// readable by the claude user), so they survive restarts. Nothing updates by itself.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, chmodSync } from "node:fs";

const run = promisify(execFile);
const PKG = "@anthropic-ai/claude-code";

export function createClaudeCode({ imageBin = "claude", dir = "/data/claude-code", log }) {
  const current = `${dir}/current`;
  const binOf = (d) => `${d}/node_modules/.bin/claude`;
  const versions = new Map(); // resolved binary path -> version (a path never changes its version)
  let latest = { at: 0, value: null };
  let job = null; // the running install or switch, so two clicks don't overlap
  let lastError = "";

  // The binary to run now.
  function bin() {
    return existsSync(binOf(current)) ? binOf(current) : imageBin;
  }

  // What identifies the running version (for restarting pooled Claudes after a switch).
  function id() {
    try { return realpathSync(binOf(current)); } catch { return "image"; }
  }

  async function versionOf(path) {
    if (!versions.has(path)) {
      const v = await run(path, ["--version"]).then(({ stdout }) => stdout.trim().split(/\s/)[0], () => "unknown");
      versions.set(path, v);
    }
    return versions.get(path);
  }

  async function latestVersion() {
    if (Date.now() - latest.at < 10 * 60_000 && latest.value) return latest.value;
    const value = await run("npm", ["view", PKG, "version"], { timeout: 30_000 }).then(({ stdout }) => stdout.trim(), () => null);
    latest = { at: Date.now(), value };
    return value;
  }

  async function status() {
    const installed = existsSync(binOf(current));
    return {
      version: await versionOf(installed ? realpathSync(binOf(current)) : imageBin),
      source: installed ? "installed" : "image",
      image: await versionOf(imageBin),
      latest: await latestVersion(),
      busy: job ? job.what : "",
      error: lastError,
    };
  }

  // Every version folder except the one `current` points to.
  function removeOthers() {
    let keep = "";
    try { keep = realpathSync(current); } catch {}
    for (const f of readdirSync(dir)) {
      const p = `${dir}/${f}`;
      if (f !== "current" && p !== keep) rmSync(p, { recursive: true, force: true });
    }
  }

  function exclusive(what, fn) {
    if (job) throw new Error(`Busy: ${job.what}`);
    job = { what };
    lastError = "";
    return fn()
      .catch((e) => { lastError = e.message; log(`claude code ${what} failed:`, e.message); throw e; })
      .finally(() => { job = null; })
      .then(() => status());
  }

  // Install a version (default: the newest) and switch to it. The switch happens only after the new
  // binary answered --version, by replacing the link in one rename.
  function install(version) {
    return exclusive("installing", async () => {
      const v = version || (await latestVersion());
      if (!/^\d+\.\d+\.\d+$/.test(String(v))) throw new Error(`no valid version to install (${v})`);
      mkdirSync(dir, { recursive: true });
      chmodSync(dir, 0o755);
      const target = `${dir}/${v}`;
      if (!existsSync(binOf(target))) {
        log(`claude code: installing ${v}`);
        rmSync(target, { recursive: true, force: true });
        await run("npm", ["install", "--prefix", target, "--no-audit", "--no-fund", "--loglevel=error", `${PKG}@${v}`], { timeout: 10 * 60_000 });
      }
      versions.delete(binOf(target));
      const got = await versionOf(binOf(target));
      if (got !== v) throw new Error(`installed ${v}, but it reports ${got}`);
      rmSync(`${current}.new`, { force: true });
      symlinkSync(v, `${current}.new`);
      renameSync(`${current}.new`, current);
      removeOthers();
      log(`claude code: now running ${v}`);
    });
  }

  // Go back to the image's copy and delete the installed versions.
  function useImage() {
    return exclusive("switching back", async () => {
      try { unlinkSync(current); } catch {}
      if (existsSync(dir)) removeOthers();
      log("claude code: now running the image's copy");
    });
  }

  return { bin, id, status, install, useImage };
}
