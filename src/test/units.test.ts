import { getEncoding } from "js-tiktoken";
import { expect, test } from "vitest";
import { indexTranscript, transcriptTape } from "../units.ts";
import { text } from "./context-fixtures.ts";

test("ordinary text keeps its exact o200k count", () => {
  const encoder = getEncoding("o200k_base");
  const samples = [
    "  Hello, world!\n\nconst value = { id: 42 };\t",
    "naïve café · 日本語 · مرحبا · 👋🌏",
    "ordinary words and CRLF\r\n".repeat(200),
    `<|endoftext|> ${"x".repeat(256)}
more text`,
  ];
  const tape = transcriptTape(
    samples.map((sample, i) => ({
      id: `unit-${i}`,
      role: "user",
      content: [text(sample)],
    })),
  );
  const { units } = indexTranscript(tape, new Map(), new Intl.DateTimeFormat("en-US"), new Map(), {
    observedUnitIds: new Set(),
    memo: new Map(),
  });
  expect(units.map(({ tokens }) => tokens)).toEqual(
    samples.map((sample) => encoder.encode(sample, [], []).length),
  );
});
