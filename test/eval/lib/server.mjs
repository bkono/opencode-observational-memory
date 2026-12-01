import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import { cpus, homedir, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export function evalConfig({ om, config = {} }) {
  return {
    ...config,
    compaction: { ...config.compaction, auto: true, background: false },
    experimental: { ...config.experimental, full_codemode: false },
    plugins: [
      { package: fileURLToPath(new URL("../plugin/capture-pre", import.meta.url)) },
      om,
      { package: fileURLToPath(new URL("../plugin/capture-post", import.meta.url)) },
    ],
  };
}

export const databasePath = () =>
  resolve(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode",
    process.env.OPENCODE_DB || "opencode.db",
  );

export function apiFor(url, password) {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  return async (method, route, body, { envelope = false, timeoutMs = 240_000 } = {}) => {
    const response = await fetch(`${url}${route}`, {
      method,
      headers: { authorization, "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const error = new Error(`${method} ${route}: ${response.status} ${await response.text()}`);
      error.status = response.status;
      throw error;
    }
    if (response.status === 204) return;
    const value = await response.json();
    return !envelope && value && Object.hasOwn(value, "data") ? value.data : value;
  };
}

export const archiveSession = (api, id) => api("PATCH", `/api/session/${id}`, { archived: true });

export async function waitForIdle(api, id) {
  await api("POST", `/api/experimental/session/${id}/wait`, undefined, { timeoutMs: 20 * 60_000 });
  return api("GET", `/api/session/${id}`);
}

export function listMessages(api, id, limit = 50) {
  return api("GET", `/api/session/${id}/message?limit=${limit}&order=asc`);
}

export async function startServer({ dir, project, config, env = {} }) {
  const password = randomBytes(24).toString("base64url");
  const fd = openSync(join(dir, "server.log"), "a", 0o600);
  let child;
  try {
    child = spawn("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd: project,
      env: {
        PATH: process.env.PATH,
        HOME: homedir(),
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        ...env,
        XDG_CONFIG_HOME: join(dir, "xdg-config"),
        XDG_CACHE_HOME: join(dir, "cache"),
        XDG_STATE_HOME: join(dir, "state"),
        OPENCODE_CONFIG_DIR: config,
        OPENCODE_CONFIG_PROJECT_DISABLE: "1",
        // This flag disables .claude instruction and skill discovery, not Claude Agent auth.
        OPENCODE_DISABLE_CLAUDE_CODE: "1",
        OPENCODE_DISABLE_FILEWATCHER: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_SERVER_PASSWORD: password,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const ready = Promise.withResolvers();
  let startup = "";
  let stopping;
  let forced = false;
  let productCrash;
  const capture = (chunk) => {
    try {
      writeSync(fd, chunk);
    } catch (error) {
      ready.reject(error);
      child.kill("SIGTERM");
    }
    if (startup === undefined) return;
    startup = (startup + chunk.toString()).slice(-16_384);
    const url = startup.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (!url) return;
    startup = undefined;
    ready.resolve(url);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  child.once("error", ready.reject);
  child.once("exit", (code, signal) => {
    const expected =
      stopping &&
      (code === 0 ||
        code === 143 ||
        signal === "SIGTERM" ||
        (forced && (code === 137 || signal === "SIGKILL")));
    if (startup === undefined && !expected) productCrash = { code, signal };
  });
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      closeSync(fd);
      ready.reject(new Error(`Server exited before readiness (${code ?? signal})`));
      resolve();
    });
  });
  function stop() {
    stopping ??= (async () => {
      child.kill("SIGTERM");
      const graceful = await Promise.race([
        closed.then(() => true),
        delay(15_000, false, { ref: false }),
      ]);
      if (!graceful) {
        forced = true;
        child.kill("SIGKILL");
        await closed;
      }
      return graceful;
    })();
    return stopping;
  }
  const timer = setTimeout(() => ready.reject(new Error("Server startup timed out")), 30_000);
  timer.unref();
  try {
    const url = await ready.promise;
    return {
      api: apiFor(url, password),
      async stop() {
        const graceful = await stop();
        if (productCrash) {
          const { code, signal } = productCrash;
          throw Object.assign(new Error(`OpenCode exited unexpectedly (${signal ?? code})`), {
            productCrash,
          });
        }
        return graceful;
      },
    };
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function startFailingProvider(dir) {
  const file = join(dir, "stub.jsonl");
  const server = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      const row = { method: request.method, path: request.url, status: 500, at: Date.now() };
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      response.writeHead(500, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: { message: "Forced OM fixture failure", type: "server_error" } }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closed;
  return {
    baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    requests: () =>
      existsSync(file)
        ? readFileSync(file, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    close() {
      if (!closed) {
        closed = new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        server.closeAllConnections();
      }
      return closed;
    },
  };
}

export const hostLoad = () => ({ oneMinute: loadavg()[0], cpuCount: cpus().length });

export async function runLanePool(lanes, run) {
  const pending = lanes.entries();
  const outcomes = new Array(lanes.length);
  await Promise.all(
    Array.from({ length: Math.min(4, lanes.length) }, async () => {
      for (const [index, lane] of pending) {
        const start = hostLoad();
        let outcome;
        try {
          outcome = await run(lane);
        } catch (error) {
          outcome = { status: "failed", reason: String(error) };
        }
        outcomes[index] = { ...outcome, lane, load: { start, end: hostLoad() } };
      }
    }),
  );
  return outcomes;
}
