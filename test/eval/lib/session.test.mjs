import { expect, test } from "vitest";
import { readMessages } from "./session.mjs";

test("follows the chronological cursor without mixing it with a fresh order", async () => {
  const seen = [];
  const rows = await readMessages(async (method, route, _body, options) => {
    const query = new URL(route, "http://localhost").searchParams;
    seen.push(Object.fromEntries(query));
    expect(method).toBe("GET");
    expect(options.envelope).toBe(true);
    return seen.length === 1
      ? { data: ["first"], cursor: { next: "token" } }
      : { data: ["last"], cursor: {} };
  }, "fixture");
  expect(rows).toEqual(["first", "last"]);
  expect(seen).toEqual([
    { limit: "200", order: "asc" },
    { limit: "200", cursor: "token" },
  ]);
});
