import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import post from "./capture-post.ts";
import pre from "./capture-pre.ts";

test("captures pre and post context and OpenAI wire data without modifying requests", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-eval-capture-"));
  vi.stubEnv("OPENCODE_OM_EVAL_CAPTURE_DIR", dir);
  const hooks = new Map();
  const context = {
    event: {
      async *subscribe({ types }) {
        expect(types).toEqual(["session.compaction.delta"]);
        yield {
          type: "session.compaction.delta",
          data: { sessionID: "synthetic", text: "private" },
        };
      },
    },
    session: {
      async hook(name, handle, { providerID } = {}) {
        const list = hooks.get(name) ?? [];
        list.push({ handle, providerID });
        hooks.set(name, list);
      },
    },
  };
  const fire = async (name, event) => {
    for (const { handle, providerID } of hooks.get(name) ?? []) {
      if (!providerID || providerID === event.model.providerID) await handle(event);
    }
  };
  const rows = (name) =>
    readFileSync(join(dir, `${name}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
  const scope = {
    sessionID: "synthetic",
    agent: "build",
    model: { providerID: "openai", id: "synthetic" },
  };
  const body = { input: [{ role: "user", content: "test" }] };
  try {
    await pre.setup(context);
    await context.session.hook("context", (event) => {
      if (event.agent === "build") event.messages.push({ role: "user", content: "added" });
    });
    const cleanup = await post.setup(context);
    const input = {
      ...scope,
      system: [],
      messages: body.input.slice(),
      options: {},
      tools: { read: {} },
    };
    await fire("context", input);
    await fire("context", { ...input, agent: "child" });
    expect(rows("context-pre")[0]).toMatchObject({
      call: 1,
      toolNames: ["read"],
      messageHashes: [expect.any(String)],
    });
    expect(rows("context-pre")[0].sha).not.toBe(rows("context-post")[0].sha);
    expect(rows("context-pre")[1].sha).toBe(rows("context-post")[1].sha);
    await fire("model.request", { ...scope, kind: "compaction", headers: { auth: "private" } });
    const request = new Request("http://example.invalid", {
      method: "POST",
      body: JSON.stringify(body),
    });
    await fire("http.request", { ...scope, kind: "primary", request });
    expect(request.bodyUsed).toBe(false);
    await fire("http.request", {
      ...scope,
      model: { providerID: "claude-agent" },
      kind: "primary",
      request,
    });
    await fire("experimental.ws.send", { ...scope, kind: "primary", frame: JSON.stringify(body) });
    await fire("experimental.ws.receive", {
      ...scope,
      kind: "primary",
      frame: JSON.stringify({ type: "response.completed", response: { id: "r" } }),
    });
    expect(rows("wire").map(({ transport, body: captured }) => [transport, captured])).toEqual([
      ["http", body],
      ["ws", body],
    ]);
    expect(rows("wire-receive")).toMatchObject([
      { body: { type: "response.completed", response: { id: "r" } } },
    ]);
    expect(rows("model-requests")).toMatchObject([{ ...scope, kind: "compaction", call: 2 }]);
    expect(rows("model-requests")[0]).not.toHaveProperty("headers");
    await cleanup();
    expect(rows("compaction-deltas")).toMatchObject([
      { type: "session.compaction.delta", sessionID: "synthetic" },
    ]);
    expect(rows("compaction-deltas")[0]).not.toHaveProperty("text");
    expect(statSync(join(dir, "wire.jsonl")).mode & 0o777).toBe(0o600);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
