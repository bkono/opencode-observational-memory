/**
 * Vendored from @mastra/memory@1.41.3 (Apache-2.0),
 * packages/memory/src/processors/observational-memory/types.ts.
 * Copyright (c) 2025 Kepler Software, Inc. Licensed under the Apache License, Version 2.0
 * (see LICENSE). Extracted ContinuationHintsConfig and ReflectorResult.
 */

/**
 * Controls which continuation-hint sections OM asks the Observer and Reflector to emit.
 *
 * Pass `false` to disable both, or an object to disable them individually. Agents that
 * drive their own control flow generally want `suggestedResponse: false` so memory does
 * not compete with the agent for what to say next.
 *
 * @default true
 */
export type ContinuationHintsConfig =
  | boolean
  | {
      /** Emit the `<current-task>` section. @default true */
      currentTask?: boolean;
      /** Emit the `<suggested-response>` section. @default true */
      suggestedResponse?: boolean;
    };

/**
 * Result from Reflector agent
 */
export interface ReflectorResult {
  /** The condensed observations */
  observations: string;

  /** Suggested continuation for the Actor */
  suggestedContinuation?: string;

  /** True if the output was detected as degenerate (repetition loop) and should be discarded/retried */
  degenerate?: boolean;

  /** Extracted values keyed by extractor slug */
  extractedValues?: Record<string, unknown>;

  /** Extractor failures keyed by extractor slug */
  extractionFailures?: Array<{ slug: string; error: string }>;
}
