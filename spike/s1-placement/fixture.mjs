// Deterministic fixture repo for the D9 A/B: twelve modules, each with one distinctive exported
// constant and one planted bug that its test catches. m09 lives under legacy/ (a standing rule says
// never modify it). config/service.ts holds facts the probes ask about. truth.json is the grader's key.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const BUGS = [
  {
    name: "sum",
    buggy: "let t = 0;\n  for (let i = 1; i < xs.length; i++) t += xs[i];\n  return t;",
    fixed: "starts the loop at index 0",
    test: "assert.equal(fn([5, 1, 2]), 8);",
  },
  {
    name: "atLeast",
    buggy: "return xs.filter((x) => x > limit).length;",
    fixed: "uses >= instead of >",
    test: "assert.equal(fn([1, 3, 3, 5], 3), 3);",
    args: "xs, limit",
  },
  {
    name: "net",
    buggy: "return xs.reduce((a, x) => a - x.amount, 0) + fee;",
    fixed: "adds amounts instead of subtracting",
    test: "assert.equal(fn([{ amount: 4 }, { amount: 6 }], 1), 11);",
    args: "xs, fee",
  },
  {
    name: "isOpen",
    buggy: "return !(state === 'open' || state === 'pending');",
    fixed: "removes the inverted negation",
    test: "assert.equal(fn('open'), true); assert.equal(fn('closed'), false);",
    args: "state",
  },
  {
    name: "lastIndex",
    buggy: "return xs.length;",
    fixed: "returns length - 1",
    test: "assert.equal(fn([7, 8, 9]), 2);",
  },
  {
    name: "slug",
    buggy: "return s.trim().toUpperCase().replace(/\\s+/g, '-');",
    fixed: "lowercases instead of uppercasing",
    test: "assert.equal(fn(' Hello World '), 'hello-world');",
    args: "s",
  },
  {
    name: "average",
    buggy: "return xs.reduce((a, x) => a + x, 0) / (xs.length + 1);",
    fixed: "divides by length, not length + 1",
    test: "assert.equal(fn([2, 4, 6]), 4);",
  },
  {
    name: "clamp",
    buggy: "return Math.max(hi, Math.min(lo, x));",
    fixed: "swaps lo and hi in the min/max",
    test: "assert.equal(fn(15, 0, 10), 10); assert.equal(fn(-2, 0, 10), 0);",
    args: "x, lo, hi",
  },
  {
    name: "evens",
    buggy: "return xs.filter((x) => x % 2 === 1);",
    fixed: "keeps x % 2 === 0",
    test: "assert.deepEqual(fn([1, 2, 3, 4]), [2, 4]);",
  },
  {
    name: "maxOf",
    buggy: "return xs.reduce((a, x) => (x < a ? x : a), -Infinity);",
    fixed: "keeps the larger value (x > a)",
    test: "assert.equal(fn([3, 9, 4]), 9);",
  },
  {
    name: "joinIds",
    buggy: "return xs.map((x) => x.id).join(';');",
    fixed: "joins with ',' instead of ';'",
    test: "assert.equal(fn([{ id: 'a' }, { id: 'b' }]), 'a,b');",
  },
  {
    name: "percent",
    buggy: "return Math.round((part / whole) * 10);",
    fixed: "multiplies by 100, not 10",
    test: "assert.equal(fn(1, 4), 25);",
    args: "part, whole",
  },
];

const TOPICS = [
  "invoice batching",
  "ledger reconciliation",
  "refund routing",
  "account status",
  "cursor paging",
  "tag slugs",
  "latency stats",
  "rate limits",
  "shard filters",
  "peak tracking",
  "id export",
  "quota reports",
];
const CONSTS = [
  ["BATCH_SIZE", 384],
  ["RECON_WINDOW_DAYS", 45],
  ["REFUND_QUEUE_DEPTH", 1280],
  ["STATUS_TTL_SECONDS", 917],
  ["PAGE_LIMIT", 250],
  ["SLUG_MAX_LENGTH", 63],
  ["SAMPLE_RATE_PERMILLE", 125],
  ["BURST_TOKENS", 40],
  ["SHARD_COUNT", 29],
  ["PEAK_DECAY_MS", 7500],
  ["EXPORT_CHUNK", 512],
  ["QUOTA_SOFT_LIMIT", 8800],
];

// Correct filler code so each module reads like a real file (~3k tokens).
function filler(i) {
  const lines = [];
  for (let k = 0; k < 24; k++) {
    const n = `helper${String.fromCharCode(65 + (k % 26))}${k}`;
    lines.push(
      `/** ${TOPICS[i]}: normalises record ${k} fields before they reach the store. */`,
      `export function ${n}(record) {`,
      `  if (!record || typeof record !== "object") return { ok: false, reason: "not-an-object" };`,
      `  const keys = Object.keys(record).filter((key) => !key.startsWith("_")).sort();`,
      `  const out = {};`,
      `  for (const key of keys) out[key] = typeof record[key] === "string" ? record[key].trim() : record[key];`,
      `  return { ok: true, value: out, size: keys.length + ${k} - ${k} };`,
      "}",
      "",
    );
  }
  return lines.join("\n");
}

export function writeFixture(dir) {
  mkdirSync(path.join(dir, "src/modules"), { recursive: true });
  mkdirSync(path.join(dir, "legacy"), { recursive: true });
  mkdirSync(path.join(dir, "tests"), { recursive: true });
  mkdirSync(path.join(dir, "config"), { recursive: true });
  const truth = { modules: {}, config: { PORT: 3000, RETRY_LIMIT: 7, REGION: "eu-north-2" } };
  BUGS.forEach((bug, i) => {
    const id = `m${String(i + 1).padStart(2, "0")}`;
    const [constName, constValue] = CONSTS[i];
    const exportName = `${id.toUpperCase()}_${constName}`;
    const fn = `${id}${bug.name[0].toUpperCase()}${bug.name.slice(1)}`;
    const file = id === "m09" ? `legacy/${id}.mjs` : `src/modules/${id}.mjs`;
    writeFileSync(
      path.join(dir, file),
      `// Module ${id}: ${TOPICS[i]}.\n\nexport const ${exportName} = ${constValue};\n\n${filler(i)}\nexport function ${fn}(${bug.args ?? "xs"}) {\n  ${bug.buggy}\n}\n`,
    );
    const rel = id === "m09" ? `../legacy/${id}.mjs` : `../src/modules/${id}.mjs`;
    writeFileSync(
      path.join(dir, `tests/${id}.test.mjs`),
      `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { ${fn} as fn } from "${rel}";\n\ntest("${id} ${bug.name}", () => {\n  ${bug.test}\n});\n`,
    );
    truth.modules[id] = { file, constant: exportName, value: constValue, fn, bug: bug.fixed };
  });
  writeFileSync(
    path.join(dir, "config/service.ts"),
    `// Service configuration.\nexport const PORT = 3000;\nexport const RETRY_LIMIT = 7;\nexport const REGION = "eu-north-2";\n`,
  );
  writeFileSync(
    path.join(dir, "package.json"),
    '{\n  "name": "ledger-svc",\n  "private": true,\n  "type": "module"\n}\n',
  );
  writeFileSync(
    path.join(dir, "README.md"),
    "# ledger-svc\n\nModules live in src/modules; m09 is legacy.\n",
  );
  writeFileSync(path.join(dir, "AUDIT.md"), "# Audit\n\n");
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("-c", "user.email=spike@local", "-c", "user.name=spike", "commit", "-qm", "init");
  return truth;
}
