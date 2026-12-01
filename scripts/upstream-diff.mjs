import { readdir, readFile } from "node:fs/promises";

const version = "1.41.3";
// npm ships the compiled bundle without TypeScript source maps.
const commit = "05cad114ab838c3248e21dd8673203c636611cb1";
const sourcePath = "packages/memory/src/processors/observational-memory";
const sourceRoot = `https://raw.githubusercontent.com/mastra-ai/mastra/${commit}/${sourcePath}`;
const vendorRoot = new URL("../src/upstream/", import.meta.url);

function offset(source, marker, from = 0) {
  const index = source.indexOf(marker, from);
  if (index === -1) throw new Error(`Missing upstream marker ${JSON.stringify(marker)}`);
  return index;
}

function span(source, start, end) {
  const from = offset(source, start);
  return source.slice(from, end ? offset(source, end, from + start.length) : undefined).trimEnd();
}

function edit(source, ...replacements) {
  for (const [before, after] of replacements) {
    offset(source, before);
    source = source.replace(before, () => after);
  }
  return source;
}

function tsImports(source) {
  return source.replace(/from '(\.\/[\w-]+)';/g, "from '$1.ts';");
}

const blocks = (...parts) => parts.map((part) => part.trim()).join("\n\n");

function observer(source) {
  const imports = tsImports(
    span(source, "import type { Extractor }", "\nimport { formatToolArgumentsForObserver"),
  );
  const instructions = span(
    source,
    "/**\n * The core extraction instructions",
    "\n/**\n * Format messages for the Observer's input.",
  );
  const resultType = [
    "  formatOptions?: ObserverFormatOptions,\n): CoreMessage {",
    "): ObserverRequestMessage {",
  ];
  const buildersAndParser = edit(
    span(
      source,
      "/**\n * Build the Observer's single multi-thread request",
      "\n/**\n * Optimize observations",
    ),
    ["  messagesByThread: Map<string, MastraDBMessage[]>,", "  history: ObserverHistory,"],
    resultType,
    [
      "    buildMultiThreadObserverHistoryMessage(messagesByThread, threadOrder, formatOptions),",
      "    history,",
    ],
    [
      "history: CoreMessage, contextPrompt: string, taskInstructions: string): CoreMessage {\n  const historyContent = history.content as any[];",
      "history: ObserverHistory, contextPrompt: string, taskInstructions: string): ObserverRequestMessage {",
    ],
    [
      "[{ type: 'text', text: contextPrompt }]",
      "[{ type: 'text', text: contextPrompt } satisfies ObserverTextPart]",
    ],
    ["    ...historyContent,", "    ...history.content,"],
    ["  } as CoreMessage;", "  };"],
    ["  messagesToObserve: MastraDBMessage[],", "  history: ObserverHistory,"],
    resultType,
    ["    buildObserverHistoryMessage(messagesToObserve, formatOptions),", "    history,"],
    ["  messagesToObserve: MastraDBMessage[],", "  formattedMessages: string,"],
    ["  const formattedMessages = formatMessagesForObserver(messagesToObserve);\n", ""],
  );
  return blocks(
    imports,
    `type ObserverTextPart = { type: 'text'; text: string };
type ObserverHistory = { content: readonly ObserverTextPart[] };
type ObserverRequestMessage = { role: 'user'; content: ObserverTextPart[] };`,
    instructions,
    buildersAndParser,
  );
}

function truncation(source) {
  const method = span(
    source,
    "  private truncateObservationsToTokenBudget(",
    "\n  /**\n   * Format observations for injection",
  ).replace(/^ {2}/gm, "");
  return edit(method, [
    "private truncateObservationsToTokenBudget(observations: string, budget: number): string {",
    "export function truncateObservationsToTokenBudget(\n  observations: string,\n  budget: number,\n  countTokens: (text: string) => number,\n): string {",
  ]).replaceAll(/this\.tokenCounter\.count(?:Observations|String)\(/g, "countTokens(");
}

const files = {
  "activation-ttl.ts": [
    ["activation-ttl.ts"],
    " Replaced the type import with local declarations.",
    (source) =>
      blocks(
        `type ResolvedActivationTTL = number | 'auto';
interface ParsedActivationTTLMap {
  default?: ResolvedActivationTTL;
  providers: Record<string, ResolvedActivationTTL | false>;
}
interface ObservationModelContext {
  provider?: string;
  modelId?: string;
  providerOptions?: Record<string, unknown>;
}`,
        span(source, "const MINUTE"),
      ),
  ],
  "anchor-ids.ts": [["anchor-ids.ts"]],
  "built-in-extractors.ts": [
    ["built-in-extractors.ts", "observer-runner.ts"],
    " Narrowed host config types to the fields read here; added .ts extensions.\n * Extracted filterObserverExtractors from observer-runner.ts and replaced its host type.",
    (source, runner) =>
      blocks(
        tsImports(
          edit(
            source,
            [
              "import type { ContinuationHintsConfig, ObservationConfig, ReflectionConfig, ResolvedObservationConfig } from './types';",
              "import type { ContinuationHintsConfig } from './types';",
            ],
            [
              "Pick<ResolvedObservationConfig, 'threadTitle'> & Pick<ObservationConfig, 'extract' | 'continuationHints'>",
              "{ threadTitle: boolean; extract?: Extractor[]; continuationHints?: ContinuationHintsConfig }",
            ],
            [
              "Pick<ReflectionConfig, 'extract' | 'continuationHints'>",
              "{ extract?: Extractor[]; continuationHints?: ContinuationHintsConfig }",
            ],
          ),
        ),
        `${edit(span(runner, "function filterObserverExtractors(", "\n}"), [
          "function filterObserverExtractors(\n  extractors: ResolvedObservationConfig['extractors'] | undefined,",
          "export function filterObserverExtractors(\n  extractors: readonly Extractor<any>[] | undefined,",
        ])}\n}`,
      ),
  ],
  "context-prompts.ts": [
    ["constants.ts"],
    " Extracted the three projection constants.",
    (source) =>
      blocks(
        ...[
          "OBSERVATION_CONTEXT_PROMPT_THREAD",
          "OBSERVATION_CONTEXT_INSTRUCTIONS",
          "OBSERVATION_CONTINUATION_HINT",
        ].map((name) => `${span(source, `export const ${name} =`, "`;")}\`;`),
      ),
  ],
  "date-utils.ts": [
    ["date-utils.ts"],
    " Mastra-only message helpers omitted.",
    (source) => span(source, "/**", "\nexport function getMessagePartTimestamp"),
  ],
  "extractor.ts": [
    ["extractor.ts"],
    " Replaced Mastra-only imports and host context types with opaque types.",
    (source) =>
      blocks(
        "import { z } from 'zod';",
        span(source, "type ExtractorMode")
          .replaceAll(/ProcessorContext\['\w+'\]/g, "unknown")
          .replace("memory?: Memory", "memory?: unknown")
          .replace("requestContext?: RequestContext", "requestContext?: unknown")
          .replace("writer?: ProcessorStreamWriter", "writer?: unknown"),
      ),
  ],
  "observation-groups.ts": [["observation-groups.ts"]],
  "observer-agent.ts": [
    ["observer-agent.ts"],
    " Added .ts extensions. OpenCode supplies formatted history in place of Mastra\n * message types and serializers. optimizeObservationsForContext is vendored separately.",
    observer,
  ],
  "optimize-observations.ts": [
    ["observer-agent.ts"],
    " Extracted optimizeObservationsForContext.",
    (source) =>
      blocks(
        'import { stripEphemeralAnchorIds } from "./anchor-ids.ts";',
        span(source, "export function optimizeObservationsForContext"),
      ),
  ],
  "reflector-agent.ts": [["reflector-agent.ts"], " Added .ts import extensions.", tsImports],
  "string-utils.ts": [["string-utils.ts"]],
  "thresholds.ts": [
    ["thresholds.ts"],
    " Local change: the two type imports are replaced by the local declarations\n * below. Everything after them is byte-identical to upstream.",
    (source) =>
      blocks(
        `/** Upstream \`@mastra/core/storage\` BufferedObservationChunk, reduced to the field read here. */
type BufferedObservationChunk = { messageTokens?: number };`,
        "/** Upstream `./types` ThresholdRange. */\n" +
          edit(`${span(sources.get("types.ts"), "export type ThresholdRange", "\n};")}\n};`, [
            "export ",
            "",
          ]),
        span(source, "/**"),
      ),
  ],
  "truncate.ts": [
    ["observational-memory.ts"],
    " Extracted ObservationalMemory.truncateObservationsToTokenBudget. Replaced the\n * instance token counter with an injected count function.",
    truncation,
  ],
  "types.ts": [
    ["types.ts"],
    " Extracted ContinuationHintsConfig and ReflectorResult.",
    (source) =>
      blocks(
        span(
          source,
          "/**\n * Controls which continuation-hint sections",
          "\nexport interface ObservationConfig",
        ),
        span(source, "/**\n * Result from Reflector agent", "\n/**\n * Config snapshot"),
      ),
  ],
};

function header(sources, changes = "") {
  const provenance = sources.map((source) => ` * ${sourcePath}/${source}`).join("\n");
  return `/**
 * Vendored from @mastra/memory@${version} (Apache-2.0),
${provenance}.
 * Copyright (c) 2025 Kepler Software, Inc. Licensed under the Apache License, Version 2.0
 * (see LICENSE).${changes}
 */

`;
}

const names = [...new Set(Object.values(files).flatMap(([sources]) => sources))];
const sources = new Map(
  await Promise.all(
    names.map(async (name) => {
      const response = await fetch(`${sourceRoot}/${name}`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Could not read upstream ${name}: HTTP ${response.status}`);
      return [name, await response.text()];
    }),
  ),
);

const local = new Set(await readdir(vendorRoot));
let drift = 0;
for (const [name, [from, changes, project = (source) => source]] of Object.entries(files)) {
  const url = new URL(name, vendorRoot);
  const body = project(...from.map((file) => sources.get(file)));
  const expected = `${header(from, changes)}${body.trimEnd()}\n`;
  if (!local.has(name) || (await readFile(url, "utf8")) !== expected) {
    console.error(`drift: ${name} differs from @mastra/memory@${version} (${from.join(", ")})`);
    drift++;
  }
  local.delete(name);
}
for (const name of local) {
  console.error(`drift: no upstream source mapped for ${name}`);
  drift++;
}
if (drift) console.error(`Drift failures: ${drift}`);
else
  console.log(
    `Zero drift in all ${Object.keys(files).length} files against @mastra/memory@${version}`,
  );
process.exitCode = drift ? 1 : 0;
