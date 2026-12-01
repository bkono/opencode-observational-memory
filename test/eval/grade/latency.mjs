export const nearestRank = (sorted, percentile) =>
  sorted[Math.ceil(sorted.length * percentile) - 1] ?? null;

export function ols(points) {
  if (!points.length) return null;
  const meanX = points.reduce((sum, { bytes }) => sum + bytes, 0) / points.length;
  const meanY = points.reduce((sum, { ms }) => sum + ms, 0) / points.length;
  let xx = 0;
  let xy = 0;
  let yy = 0;
  for (const { bytes, ms } of points) {
    xx += (bytes - meanX) ** 2;
    xy += (bytes - meanX) * (ms - meanY);
    yy += (ms - meanY) ** 2;
  }
  if (!xx) return { slope: null, intercept: meanY, rSquared: null };
  const slope = xy / xx;
  return { slope, intercept: meanY - slope * meanX, rSquared: yy ? xy ** 2 / (xx * yy) : null };
}

export function gradeLatency(samples) {
  const points = [];
  for (const { attachmentBytes: bytes, ms } of samples) {
    if (Number.isFinite(bytes) && bytes >= 0 && Number.isFinite(ms) && ms >= 0)
      points.push({ bytes, ms });
  }
  points.sort((a, b) => a.bytes - b.bytes);
  let start = 0;
  const deciles = [];
  for (let decile = 1; decile <= 10; decile++) {
    const end = Math.ceil((points.length * decile) / 10);
    if (end === start) continue;
    const bucket = points.slice(start, end);
    deciles.push({
      decile,
      count: bucket.length,
      minBytes: bucket[0].bytes,
      maxBytes: bucket.at(-1).bytes,
      p95Ms: nearestRank(
        bucket.map(({ ms }) => ms).sort((a, b) => a - b),
        0.95,
      ),
    });
    start = end;
  }
  const p95Rank = Math.ceil(points.length * 0.95);
  const p95AttachmentBytes = points[p95Rank - 1]?.bytes ?? null;
  const p95MsAtP95AttachmentBytes = nearestRank(
    points
      .filter(({ bytes }) => bytes === p95AttachmentBytes)
      .map(({ ms }) => ms)
      .sort((a, b) => a - b),
    0.95,
  );
  return {
    samples: points.length,
    rejected: samples.length - points.length,
    fit: ols(points),
    deciles,
    p95AttachmentBytes,
    p95MsAtP95AttachmentBytes,
    needsRowEvents: p95MsAtP95AttachmentBytes === null ? null : p95MsAtP95AttachmentBytes >= 50,
  };
}
