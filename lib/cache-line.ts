/**
 * The one line under the AI spend total in Stats, e.g. "Prompt cache: 61% of
 * input re-read from cache, saved $4.20". Null before any cached call, so the
 * card looks as it always did until caching has something to show.
 */
export function cacheLine(cache: { readShare: number; savedUsd: number } | null | undefined): string | null {
  if (!cache || (cache.readShare === 0 && Math.abs(cache.savedUsd) < 0.005)) return null;
  const share = `${Math.round(cache.readShare * 100)}% of input re-read from cache`;
  const money = cache.savedUsd >= 0 ? `saved $${cache.savedUsd.toFixed(2)}` : `cost $${(-cache.savedUsd).toFixed(2)} extra`;
  return `Prompt cache: ${share}, ${money}`;
}
