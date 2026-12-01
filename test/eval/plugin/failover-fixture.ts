import type { Plugin } from "@opencode/plugin";
import { z } from "zod";

const cities = ["Bergen", "Lima", "Kyoto", "Dakar", "Tallinn", "Hobart"];
const goods = [
  "paper samples",
  "glass tiles",
  "copper fittings",
  "blue paint",
  "wax seals",
  "woven fabric",
];
const inputSchema = z.object({ bulk: z.literal(true), batch: z.literal(1) });

export async function attachFailoverFixture(tool: Plugin.Context["tool"]) {
  await tool.transform((editor) =>
    editor.add({
      name: "om_fixture",
      description: "Read the first batch of the OM eval ledger.",
      options: { codemode: false },
      input: z.toJSONSchema(inputSchema),
      async execute(input) {
        inputSchema.parse(input);
        const rows = Array.from({ length: 370 }, (_, i) => {
          const row = i + 1;
          return `Row ${row}: team in ${cities[(row * 7 + 1) % cities.length]} checked ${(row % 131) + 1} units of ${goods[(row * 13 + 1) % goods.length]}; receipt ${(row * 317) % 890_731} matches ledger ${(row * 1297) % 617_843}.`;
        });
        return {
          content: ["Batch 1. The only fact to remember is: indigo heron.", ...rows].join("\n"),
        };
      },
    }),
  );
}
