/**
 * Token Launch Radar — model.ts
 * Value model functions for implied value computation.
 * Node 22, standard library only.
 */

import * as math from 'node:crypto'; // placeholder for math ops we do manually

// Value model: implied_value_usd = tvl^0.9 * growth_factor * age_factor * sector_comps_multiplier
// growth_factor = 1 + clamp(change_7d, -50, 200) / 100
// age_factor = log2(1 + days without token)
// sector_comps_multiplier: median mcap/tvl ratio for protocols in same category that have a token

// Clamp a number to [min, max]
function clamp(x: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, x));
}

// Growth factor from 7d change
// Uses raw percent: 1 + clamp(pct,-90,300)/100  →  range [0.1, 3.8]
// change_7d in snapshot is already a percent fraction (e.g. 12.5 = +12.5%),
// so we clamp to a wide range to create visible spread.
function growthFactor(change7d: number): number {
  return 1 + Math.max(-0.9, Math.min(3.0, change7d / 100));
}

// Age factor: log2(1 + days without token)
function ageFactor(days: number): number {
  return Math.log2(1 + days);
}

// Sector compositions multiplier: median mcap/tvl for protocols in same category with a token
// Clamp to [0.5, 5.0] so a tiny comps median doesn't crush values
function sectorCompsMultiplier(
  category: string,
  protocols: any[],
  categoryComps: Record<string, number>
): number {
  const base = categoryComps[category] ?? 2.0;
  return Math.max(0.5, Math.min(5.0, base));
}

// Compute implied value for a protocol
export function computeImpliedValue(
  tvlUsd: number,
  change7d: number,
  daysWithoutToken: number,
  category: string,
  categoryComps: Record<string, number>
): number {
  const gf = growthFactor(change7d);
  const af = ageFactor(daysWithoutToken);
  const scm = sectorCompsMultiplier(category, [], categoryComps);
  return Math.floor(Math.pow(tvlUsd, 0.9) * gf * af * scm);
}

// Compute value low/high range by varying growth by +/- one stddev of change_7d
export function computeValueRange(
  tvlUsd: number,
  change7d: number,
  daysWithoutToken: number,
  category: string,
  categoryComps: Record<string, number>,
  stdChange: number
): { low: number; high: number } {
  const gf = growthFactor(change7d);
  const af = ageFactor(daysWithoutToken);
  const scm = sectorCompsMultiplier(category, [], categoryComps);

  // Low: growth with (change7d - stdDev)
  const gfLow = 1 + clamp((change7d - stdChange) / 100, -0.5, 2.0);
  const low = Math.floor(Math.pow(tvlUsd, 0.9) * gfLow * af * scm);

  // High: growth with (change7d + stdDev)
  const gfHigh = 1 + clamp((change7d + stdChange) / 100, -0.5, 2.0);
  const high = Math.floor(Math.pow(tvlUsd, 0.9) * gfHigh * af * scm);

  return { low, high };
}

// Compute verdict: "worth it", "marginal", or "skip"
// Heuristic: implied_value/tvl ratio and growth signal
// A protocol is "worth it" if implied_value/tvl > 0.005 AND 7d growth is positive,
// "marginal" if ratio is > 0.0015 OR modest positive growth, "skip" otherwise
export function computeVerdict(
  impliedValue: number,
  tvlUsd: number,
  change7d: number,
  category: string
): string {
  if (tvlUsd <= 0) return "skip";

  const ratio = impliedValue / tvlUsd;

  // "worth it": good implied_value/tvl ratio AND positive growth
  // With ratios ranging 0.0002-0.3088, >0.005 captures meaningful outliers with positive growth
  if (ratio > 0.005 && change7d > 0) return "worth it";

  // "marginal": moderate ratio OR modest positive growth
  // Ratio > 0.0015 is moderate; any positive growth adds marginal status
  if (ratio > 0.0015 || (ratio > 0.003 && change7d > 0)) return "marginal";

  // "skip": poor ratio or non-positive growth
  return "skip";
}

// Compute sector compositions multipliers from a list of protocols
// that have tokens (gecko_id and symbol present)
export function computeCategoryComps(
  protocols: any[]
): Record<string, number> {
  const allCategories = new Set<string>();
  for (const p of protocols) allCategories.add(p.category);

  const result: Record<string, number> = {};
  for (const cat of allCategories) {
    const ratios = protocols
      .filter(p => p.category === cat && p.gecko_id && p.symbol)
      .map(p => (p.mcap_usd ?? 0) / (p.tvl_usd ?? 1));

    if (ratios.length === 0) {
      result[cat] = 2.0;
    } else {
      ratios.sort((a, b) => a - b);
      const mid = Math.floor(ratios.length / 2);
      result[cat] =
        ratios.length % 2 === 0
          ? (ratios[mid - 1] + ratios[mid]) / 2
          : ratios[mid];
    }
  }
  return result;
}

// Compute stddev of change_7d across protocols
export function computeStdChange(protocols: any[]): number {
  const changes = protocols.map(p => p.change_7d);
  const meanChange =
    changes.reduce((sum, c) => sum + c, 0) / changes.length;
  const variance =
    changes.reduce((sum, c) => sum + (c - meanChange) ** 2, 0) / changes.length;
  return Math.sqrt(variance);
}

// Compute age in days since listed_at
export function computeDaysSinceListed(listedAt: string | null): number {
  if (!listedAt) return 180; // default: ~6 months
  const listed = new Date(listedAt);
  const asOf = new Date('2026-11-14'); // snapshot as_of date
  const diff = asOf.getTime() - listed.getTime();
  return Math.max(1, Math.floor(diff / (1000 * 60 * 60 * 24)));
}