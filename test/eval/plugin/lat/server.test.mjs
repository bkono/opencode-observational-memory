import { expect, test } from "vitest";
import plugin from "./server.ts";

test("measures the context call and returns counts without returning rows or attachments", async () => {
  const user = { type: "user", files: [{ data: "YQ==" }] };
  const assistant = {
    type: "assistant",
    content: [
      {
        type: "tool",
        state: {
          status: "completed",
          content: [{ type: "file", uri: "data:text/plain;base64,YmM=" }],
        },
      },
    ],
  };
  const rows = [user, assistant];
  let measure;
  let read = 0;
  let disposed = false;
  const cleanup = await plugin.setup({
    rpc: {
      async register(definition, handlers) {
        measure = async (input) =>
          definition.methods.measure.output.parse(await handlers.measure(input));
        return {
          dispose() {
            disposed = true;
          },
        };
      },
    },
    session: {
      async context() {
        read++;
        return rows;
      },
    },
  });
  expect(await measure({ sessionID: "ses_synthetic-fixture" })).toEqual({
    ms: expect.any(Number),
    rows: 2,
    attachments: 2,
    attachmentBytes: 3,
    jsonBytes: Buffer.byteLength(JSON.stringify(rows)),
  });
  expect(read).toBe(1);
  await cleanup();
  expect(disposed).toBe(true);
});
