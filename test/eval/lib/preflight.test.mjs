import { expect, test } from "vitest";
import { CLAUDE, OPENAI, TERRA, warmModels } from "./preflight.mjs";

test("uses stateless generation and stops at the first signed-out provider", async () => {
  const sent = [];
  const result = await warmModels(
    async (method, route, body) => {
      sent.push({ method, route, model: body.model });
      if (body.model === CLAUDE) throw Object.assign(new Error("Not logged in"), { status: 502 });
      return { text: "OK" };
    },
    [OPENAI, CLAUDE, TERRA],
  );
  expect(sent).toEqual(
    [OPENAI, CLAUDE].map((model) => ({
      method: "POST",
      route: "/api/experimental/generate/text",
      model,
    })),
  );
  expect(result).toMatchObject({
    warmed: [{ model: "openai/gpt-6.1-sol", ok: true }],
    failure: { provider: "claude-agent", model: "claude-agent/opus", status: "signed-out" },
  });
});
