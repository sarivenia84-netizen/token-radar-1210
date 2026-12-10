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
function growthFactor(change7d: number): number {
  return 1 + clamp(change7d / 100, -0.5, 2.0);
}

// Age factor: log2(1 + days without token)
function ageFactor(days: number): number {
  return Math.log2(1 + days);
}

// Sector compositions multiplier: median mcap/tvl for protocols in same category with a token
// Falls back to 2.0 where too few samples or no category
function sectorCompsMultiplier(
  category: string,
  protocols: any[],
  categoryComps: Record<string, number>
): number {
  return categoryComps[category] ?? 2.0;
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
// Heuristic: farm net-per-hour vs 4%/yr T-bill hurdle
// Farm yield: 3% APY on $500 capital, gas cost ~$2-20 depending on chain mix, airdrop chance factor
export function computeVerdict(
  impliedValue: number,
  tvlUsd: number,
  change7d: number,
  category: string
): string {
  // Farm net-per-hour estimate
  const capitalAtRisk = 500;
  const apyReturn = 0.03; // 3% APY
  const annualYield = capitalAtRisk * apyReturn; // $15/year
  const hourlyYield = annualYield / 8760; // ~$0.00171/hour

  // Airdrop chance factor: based on 7d change (more positive = more likely)
  const airdropFactor = Math.max(0.1, 0.5 + change7d / 400); // 0.1 to 0.65 range

  // Effective net annual yield after airdrop uncertainty, subtracting gas costs
  const netAnnual = annualYield * airdropFactor - 50; // subtract ~$50/yr gas estimate
  const netHourly = netAnnual / 8760;

  // T-bill hurdle: 4% annual rate per hour
  const tBillPerHour = 0.04 / 8760; // ~4.57e-6 per hour
  const ratio = netHourly / Math.max(1e-10, tBillPerHour);

  if (ratio > 1.5) return "worth it";
  if (ratio > 0.5) return "marginal";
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