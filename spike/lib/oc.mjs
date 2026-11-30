// Throwaway spike helpers: a private OpenCode server with spike plugins, driven through the CLI.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, openSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Each server gets a random password; clients look it up by URL.
const passwords = new Map();
export const passwordFor = (url) =>
  passwords.get(url) ?? process.env.OPENCODE_SERVER_PASSWORD ?? "";

const listening = (port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

/** Starts `opencode serve` with an isolated config dir that loads the given plugin dirs. */
export async function startServer({ dir, port, plugins, env = {}, experimental }) {
  if (await listening(port)) throw new Error(`port ${port} is in use; stop that server first`);
  const password = randomBytes(24).toString("base64url");
  const config = path.join(dir, "config");
  mkdirSync(config, { recursive: true });
  writeFileSync(
    path.join(config, "opencode.json"),
    `${JSON.stringify({ plugins, ...(experimental ? { experimental } : {}) }, null, 2)}\n`,
  );
  const log = openSync(path.join(dir, "server.log"), "a");
  const child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: dir,
    env: {
      ...process.env,
      ...env,
      OPENCODE_CONFIG_DIR: config,
      OPENCODE_SERVER_PASSWORD: password,
    },
    stdio: ["ignore", log, log],
    detached: true,
  });
  const url = `http://127.0.0.1:${port}`;
  passwords.set(url, password);
  for (let i = 0; i < 60; i++) {
    try {
      await api(url, "GET", "/api/session?limit=1");
      const stop = () => {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      };
      return { url, child, stop };
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`server on ${port} did not start; see ${dir}/server.log`);
}

const cliEnv = (url) => ({ ...process.env, OPENCODE_SERVER_PASSWORD: passwordFor(url) });

/**
 * A fresh server answers before its model catalog has loaded; calls in that window fail with
 * ModelNotFoundError. Wait until every listed model ("provider/id") is in the catalog.
 */
export async function waitForModels(url, models, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let missing = models;
  while (Date.now() < deadline) {
    try {
      const listed = await api(url, "GET", "/api/model?types=chat");
      const have = new Set((listed.data ?? listed).map((m) => `${m.providerID}/${m.id}`));
      missing = models.filter((m) => !have.has(m.split("#")[0]));
      if (missing.length === 0) {
        // The catalog listing is ready before the request location's resolver: the first
        // generate.text calls into a fresh location fail with ModelNotFoundError. Warm it.
        const [providerID, rest] = models[0].split("/");
        const [id, variant] = rest.split("#");
        await api(url, "POST", "/api/experimental/generate/text", {
          prompt: "Reply OK",
          model: { providerID, id, ...(variant ? { variant } : {}) },
        });
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`models not in catalog after ${timeoutMs} ms: ${missing.join(", ")}`);
}

export async function api(url, method, route, body) {
  const args = ["api", "--server", url, method, route];
  if (body !== undefined) args.push("-d", JSON.stringify(body));
  const { stdout } = await run("opencode", args, {
    env: cliEnv(url),
    maxBuffer: 512 * 1024 * 1024,
  });
  return stdout.trim() ? JSON.parse(stdout) : undefined;
}

/** One prompt through `opencode run`, returning the parsed JSON events. */
export async function prompt(url, { cwd, session, model, text, timeoutMs = 20 * 60_000 }) {
  const args = ["run", "--server", url, "--archived", "--auto", "--format", "json"];
  if (session) args.push("--session", session);
  if (model) args.push("-m", model);
  args.push(text);
  const started = Date.now();
  try {
    const { stdout, stderr } = await run("opencode", args, {
      cwd,
      env: cliEnv(url),
      maxBuffer: 512 * 1024 * 1024,
      timeout: timeoutMs,
    });
    return { events: parse(stdout), stderr, ms: Date.now() - started, ok: true };
  } catch (error) {
    return {
      events: parse(error.stdout ?? ""),
      stderr: `${error.stderr ?? ""}\n${error.message}`,
      ms: Date.now() - started,
      ok: false,
    };
  }
}

const parse = (stdout) =>
  stdout
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line));

export const sessionOf = (events) => events.find((e) => e.sessionID)?.sessionID;

/** Runs async tasks with a concurrency limit, preserving order. */
export async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    }),
  );
  return results;
}
