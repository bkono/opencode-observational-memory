/**
 * Vendored from @mastra/memory@1.41.3 (Apache-2.0),
 * packages/memory/src/processors/observational-memory/observer-agent.ts.
 * Copyright (c) 2025 Kepler Software, Inc. Licensed under the Apache License, Version 2.0
 * (see LICENSE). Extracted optimizeObservationsForContext.
 */

import { stripEphemeralAnchorIds } from "./anchor-ids.ts";

export function optimizeObservationsForContext(observations: string): string {
  let optimized = stripEphemeralAnchorIds(observations);

  // Remove 🟡 and 🟢 emojis (keep 🔴 for critical items)
  optimized = optimized.replace(/🟡\s*/g, '');
  optimized = optimized.replace(/🟢\s*/g, '');

  // Remove arrow indicators
  optimized = optimized.replace(/\s*->\s*/g, ' ');

  // Clean up multiple spaces
  optimized = optimized.replace(/  +/g, ' ');

  // Clean up multiple newlines
  optimized = optimized.replace(/\n{3,}/g, '\n\n');

  return optimized.trim();
}
