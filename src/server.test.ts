import { describe, expect, it } from "vitest";
import plugin, { disabled, PLUGIN_ID } from "./server.ts";

describe("plugin entry", () => {
  it("exports a promise plugin definition", () => {
    expect(plugin.id).toBe(PLUGIN_ID);
    expect(typeof plugin.setup).toBe("function");
  });

  it("is disabled only by OPENCODE_OM_DISABLE", () => {
    expect(disabled({})).toBe(false);
    expect(disabled({ OPENCODE_OM_DISABLE: "1" })).toBe(true);
    expect(disabled({ OPENCODE_OM_DISABLE: "true" })).toBe(true);
    expect(disabled({ OPENCODE_OM_DISABLE: "0" })).toBe(false);
  });
});
