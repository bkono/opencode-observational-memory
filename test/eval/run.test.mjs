import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { planWaves, runWaves } from "./lib/plan.mjs";
import { writeReport } from "./report.mjs";

test("requires an explicit run mode before considering real provider calls", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("run.mjs", import.meta.url))], {
    encoding: "utf8",
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("--preflight-only, --smoke, --full, --lt-only, or --lat-only");
});

test("selects only the requested targeted rerun", () => {
  expect(
    planWaves("lt")
      .flat()
      .map(({ id }) => id),
  ).toEqual(["LT-openai", "LT-claude"]);
  expect(planWaves("lat").flat()).toEqual([
    { id: "LAT", kind: "LAT", smoke: false, forceSynthetic: true },
  ]);
});

test.each(["--preflight-only", "--lt-only"])(
  "%s checks version, catalog, and warm calls before launching lanes",
  (mode) => {
    const dir = mkdtempSync(join(tmpdir(), "om-eval-preflight-"));
    const bin = join(dir, "bin");
    const out = join(dir, "out");
    try {
      mkdirSync(bin);
      writeFileSync(
        join(bin, "opencode"),
        `#!${process.execPath}
if (process.argv[2] === "--version") {
  console.log("opencode v2.4.3");
  process.exit(0);
}
const { createServer } = require("node:http");
const server = createServer(async (request, response) => {
  const url = new URL(request.url, "http://localhost");
  response.setHeader("content-type", "application/json");
  if (url.pathname === "/api/model" && url.searchParams.get("location[directory]") === process.env.OPENCODE_CONFIG_DIR) {
    response.end(JSON.stringify({ data: [
      { providerID: "openai", id: "gpt-6.1-sol", enabled: true },
      { providerID: "openai", id: "gpt-6.1-terra", enabled: true },
      { providerID: "claude-agent", id: "opus", enabled: true },
      { providerID: "claude-agent", id: "haiku", enabled: true }
    ] }));
  } else if (url.pathname === "/api/experimental/generate/text") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { model } = JSON.parse(body);
    console.log("warm", model.id);
    if (model.id === "opus") response.writeHead(502).end('{"message":"Claude Code is not logged in"}');
    else response.end('{"data":{"text":"OK"}}');
  } else response.writeHead(404).end('{"message":"Wrong route or catalog location"}');
});
server.listen(0, "127.0.0.1", () => console.log("server listening on http://127.0.0.1:" + server.address().port));
process.once("SIGTERM", () => server.close());
`,
        { mode: 0o700 },
      );
      const result = spawnSync(
        process.execPath,
        [fileURLToPath(new URL("run.mjs", import.meta.url)), mode, "--out", out],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          timeout: 4_000,
        },
      );
      expect(result.status).toBe(1);
      const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
      expect(summary).toMatchObject({
        outcomes: [],
        preflight: {
          ok: false,
          version: "opencode v2.4.3",
          catalog: { missing: [] },
          warmed: [{ model: "openai/gpt-6.1-sol" }, { model: "openai/gpt-6.1-terra" }],
          failure: { provider: "claude-agent", model: "claude-agent/opus", status: "signed-out" },
        },
      });
      expect(readFileSync(join(out, "preflight", "server.log"), "utf8")).not.toContain(
        "warm haiku",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  ["opencode v2.4.3", true],
  ["opencode v2.4.4", false],
])("--lat-only checks %s without starting a warmup server", (version, ok) => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-lat-version-"));
  try {
    const out = join(dir, "out");
    const calls = join(dir, "args");
    writeFileSync(
      join(dir, "opencode"),
      `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(calls)}, process.argv[2] + "\\n");
if (process.argv[2] === "--version") console.log(${JSON.stringify(version)});
else process.exitCode = 1;
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("run.mjs", import.meta.url)), "--lat-only", "--out", out],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        timeout: 4_000,
      },
    );
    expect(result.status).toBe(1);
    const summary = JSON.parse(readFileSync(join(out, "summary.json"), "utf8"));
    expect(summary.preflight).toMatchObject({ ok, version, scope: "version-only" });
    expect(summary.preflight).not.toHaveProperty("warmed");
    expect(summary.outcomes.map(({ lane }) => lane)).toEqual(ok ? ["LAT"] : []);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(
      ok ? ["--version", "serve"] : ["--version"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("schedules only the requested smoke jobs and never launches one after failed preflight", async () => {
  const waves = planWaves("smoke");
  const expected = [["LAT"], ["G"], ["openai-off-1", "openai-on-1", "claude-on-1"]];
  expect(waves.map((wave) => wave.map(({ id }) => id))).toEqual(expected);
  expect(waves[0][0].smoke).toBe(true);
  const sent = [];
  const launch = ({ id }) => {
    sent.push(id);
    return { status: "passed" };
  };
  await expect(runWaves({ ok: false }, waves, launch)).resolves.toEqual([]);
  expect(sent).toEqual([]);
  expect((await runWaves({ ok: true }, waves, launch)).map(({ lane }) => lane)).toEqual(
    expected.flat(),
  );
  expect(sent).toEqual(expected.flat());
});

test("keeps the full trial counts distinct from the smoke", () => {
  const waves = planWaves("full");
  expect(waves[1].map(({ id }) => id)).toEqual(["LT-openai", "LT-claude", "G"]);
  expect(waves[2].every(({ kind }) => kind === "H")).toBe(true);
  const jobs = waves.flat();
  const count = (kind, provider, om) =>
    jobs.filter(
      (job) =>
        job.kind === kind &&
        job.model.providerID === provider &&
        (om === undefined || job.om === om),
    );
  expect(count("H", "openai", "on")).toHaveLength(6);
  expect(count("H", "openai", "off")).toHaveLength(3);
  expect(count("H", "claude-agent", "on")).toHaveLength(4);
  expect(count("H", "claude-agent", "off")).toHaveLength(2);
  expect(count("RULE", "openai").map(({ trials }) => trials)).toEqual([8, 8, 8]);
  expect(count("RULE", "claude-agent").map(({ trials }) => trials)).toEqual([6]);
});

test.each([true, false])("only a product crash stops later waves (%s)", async (productCrash) => {
  const sent = [];
  const outcomes = await runWaves(
    { ok: true },
    [[{ id: "lat" }], [{ id: "lt" }], [{ id: "h" }], [{ id: "rule" }]],
    (job) => {
      sent.push(job.id);
      return job.id === "lt" ? { status: "failed", productCrash } : { status: "passed" };
    },
    (wave) => wave[0].lane === "lt",
  );
  const expected = productCrash ? ["lat", "lt"] : ["lat", "lt", "h", "rule"];
  expect(sent).toEqual(expected);
  expect(outcomes.map(({ lane }) => lane)).toEqual(expected);
});

test("writes private reports with preflight and graded lane numbers", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-report-"));
  try {
    const load = { oneMinute: 1, cpuCount: 8 };
    const summary = {
      head: "test",
      mode: "smoke",
      preflight: { ok: true },
      load: { start: load, end: load },
      outcomes: [
        {
          lane: "openai-on-1",
          status: "passed",
          score: 100,
          total: 100,
          duplicateReads: 0,
          calls: 42,
          activations: 2,
        },
      ],
    };
    writeReport(dir, summary);
    expect(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"))).toEqual(summary);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain(
      "100/100. 0 duplicate reads, 42 calls, 2 activations.",
    );
    for (const file of ["summary.json", "report.md"])
      expect(statSync(join(dir, file)).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports unattributable Claude sync and cites the independent switch evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-report-full-"));
  try {
    const load = { oneMinute: 1, cpuCount: 8 };
    writeReport(dir, {
      head: "test",
      mode: "full",
      preflight: { ok: true },
      load: { start: load, end: load },
      outcomes: [
        {
          lane: "LT-claude",
          status: "ungraded",
          evidence: "lane",
          grades: {
            a: {
              ok: null,
              distinctIDs: 2,
              budget: 2,
              steadyTransitions: 1,
              failures: [],
              unattributable: 1,
            },
            c: {
              ok: true,
              summarizerSends: 0,
              completed: 1,
              unmatched: [],
              missingTriggers: [],
              providerSwitchFired: false,
            },
          },
        },
      ],
    });
    const rows = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")).predicate;
    expect(rows).toContainEqual(
      expect.objectContaining({ provider: "claude-agent", item: "a", verdict: "unattributable" }),
    );
    const report = readFileSync(join(dir, "report.md"), "utf8");
    expect(report).toContain("1 unattributable");
    expect(report).toContain("LT switch did not fire; see Phase 5 L12 (stub small-window switch)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
