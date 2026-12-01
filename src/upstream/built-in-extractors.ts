/**
 * Vendored from @mastra/memory@1.41.3 (Apache-2.0),
 * packages/memory/src/processors/observational-memory/built-in-extractors.ts,
 * packages/memory/src/processors/observational-memory/observer-runner.ts.
 * Copyright (c) 2025 Kepler Software, Inc. Licensed under the Apache License, Version 2.0
 * (see LICENSE). Narrowed host config types to the fields read here; added .ts extensions.
 * Extracted filterObserverExtractors from observer-runner.ts and replaced its host type.
 */

import { z } from 'zod';

import { Extractor, validateExtractorList } from './extractor.ts';
import type { ContinuationHintsConfig } from './types.ts';

const currentTaskInstructions = `State the current task(s) explicitly. Can be single or multiple:
- Primary: What the agent is currently working on
- Secondary: Other pending tasks (mark as "waiting for user" if appropriate)

If the agent started doing something without user approval, note that it's off-task.`;

const suggestedResponseInstructions = `Hint for the agent's immediate next message. Examples:
- "I've updated the navigation model. Let me walk you through the changes..."
- "The assistant should wait for the user to respond before continuing."
- Call the view tool on src/example.ts to continue debugging.`;

const threadTitleInstructions = `A short, noun-phrase title for this conversation (2-5 words). Examples:
- "Auth bug fix" — not "Fixing the auth bug"
- "Dark mode toggle" — not "User wants dark mode toggle added"
- "Deployment pipeline setup" — not "Setting up deployment pipeline for project"
Write the title in the same language the user's messages are written in.
Only update when the topic meaningfully changes.`;

export function createCurrentTaskExtractor(): Extractor<string> {
  return new Extractor(
    {
      name: 'current-task',
      instructions: currentTaskInstructions,
      schema: z.string(),
      metadataKeyPath: 'currentTask',
    },
    true,
  );
}

export function createSuggestedResponseExtractor(): Extractor<string> {
  return new Extractor(
    {
      name: 'suggested-response',
      instructions: suggestedResponseInstructions,
      schema: z.string(),
      metadataKeyPath: 'suggestedResponse',
    },
    true,
  );
}

export function createThreadTitleExtractor(): Extractor<string> {
  return new Extractor(
    {
      name: 'thread-title',
      instructions: threadTitleInstructions,
      schema: z.string(),
      metadataKeyPath: 'threadTitle',
    },
    true,
  );
}

export interface ResolvedContinuationHints {
  currentTask: boolean;
  suggestedResponse: boolean;
}

/**
 * Normalize the user-facing `continuationHints` config into explicit per-section flags.
 * Both sections stay enabled unless the caller opts out, so omitting the config is a no-op.
 */
export function resolveContinuationHints(config: ContinuationHintsConfig | undefined): ResolvedContinuationHints {
  if (config === undefined || config === true) {
    return { currentTask: true, suggestedResponse: true };
  }
  if (config === false) {
    return { currentTask: false, suggestedResponse: false };
  }
  return {
    currentTask: config.currentTask ?? true,
    suggestedResponse: config.suggestedResponse ?? true,
  };
}

interface ComposeExtractorOptions {
  continuationHints?: ContinuationHintsConfig;
  includeThreadTitle?: boolean;
  userExtractors?: readonly Extractor<any>[];
}

export function composeExtractors(options: ComposeExtractorOptions): Extractor<any>[] {
  const continuationHints = resolveContinuationHints(options.continuationHints);
  const extractors: Extractor<any>[] = [];
  if (continuationHints.currentTask) {
    extractors.push(createCurrentTaskExtractor());
  }
  if (continuationHints.suggestedResponse) {
    extractors.push(createSuggestedResponseExtractor());
  }
  if (options.includeThreadTitle) {
    extractors.push(createThreadTitleExtractor());
  }
  extractors.push(...(options.userExtractors ?? []));
  return validateExtractorList(extractors);
}

export function composeObservationExtractors(
  config: { threadTitle: boolean; extract?: Extractor[]; continuationHints?: ContinuationHintsConfig },
): Extractor[] {
  return composeExtractors({
    continuationHints: config.continuationHints,
    includeThreadTitle: config.threadTitle,
    userExtractors: config.extract,
  });
}

export function composeReflectionExtractors(
  config: { extract?: Extractor[]; continuationHints?: ContinuationHintsConfig },
): Extractor[] {
  return composeExtractors({
    continuationHints: config.continuationHints,
    userExtractors: config.extract,
  });
}

export function filterObserverExtractors(
  extractors: readonly Extractor<any>[] | undefined,
  skipContinuationHints?: boolean,
) {
  const configuredExtractors = extractors ?? [];
  if (!skipContinuationHints) {
    return configuredExtractors;
  }
  return configuredExtractors.filter(
    extractor => extractor.slug !== 'current-task' && extractor.slug !== 'suggested-response',
  );
}
