import type { BoxCurveSummary, MasterCatalogStat, OutlierBid, PriceHistoryRow, ScopeConflict, UnitMismatch } from "@/types";
import type { BidHistoryRow } from "./supabase";
import type { MasterCatalogRecord } from "./airtablePricing";
import { combineSplitBids, type AcceptedLine } from "./combineBids";
import { normalizeDescription } from "./normalizeText";
import { scopeConflict } from "./inletScope";
import { applyJobSize, jobTotals } from "./jobSize";
import {
  blendWithCurve,
  boxLabel,
  concreteSqFt,
  curvePrice,
  fitBoxCurve,
  listedSizes,
  ownShare,
  parseBoxItem,
  type BoxBid,
  type BoxSize,
} from "./boxCurve";
import { priceChecks } from "./priceCheck";
import { normalizeUnit, unitsConflict } from "./units";
import { parseBidDate } from "./priceTrend";
import { monthlyHistory, recentWindow, recommend } from "./recommendedPrice";

const REVIEW = "REVIEW";
const OUTLIER_TRIM_PCT = 0.1;
const MIN_SAMPLES_FOR_TRIM = 5;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function resolveMasterItem(
  description: string,
  dictionaryMap: Map<string, string>,
): string {
  return dictionaryMap.get(normalizeDescription(description)) ?? REVIEW;
}

interface StatRow {
  count: number;
  weightedAvg: number;
  median: number;
  low: number;
  high: number;
}

interface Sample {
  price: number;
  qty: number;
  projectName: string;
  contractor: string;
  /** Bid date (YYYY-MM-DD), or null when the bid tab had none. */
  date: string | null;
}

/**
 * A bid is thrown out when its price is far from the rest of the item's bids, judged on a ratio
 * scale (a $20 price for a $90 item is as far off as $450 is). "Far" is measured in robust spreads
 * from the median of the log-prices, and the spread never counts as smaller than 0.25, so a bid is
 * never thrown out unless it is under about 0.42 times or over about 3.5 times the item's typical price.
 */
const SCREEN_MIN_SAMPLES = 8;
/** Stray low prices are usually placeholders ($0.01, $1), so they are screened closely; a high price is more often a real expensive job, so it gets more room. */
const SCREEN_MAX_DEVIATIONS_LOW = 3.5;
const SCREEN_MAX_DEVIATIONS_HIGH = 5;
const SCREEN_MIN_SPREAD = 0.25;
/** If this share or more of an item's bids would go, the item has two kinds of bid, not stray ones: keep them all. */
const SCREEN_MAX_REMOVED_SHARE = 0.25;
/**
 * A price under this fraction of the item's median is a token bid ($0.01 or $1 against a $1,500 item),
 * never a real price, so it is always thrown out, even when many bidders do it (allowance items such as
 * ductile iron fittings draw a lot of them). The median is taken over all bids, so this only works while
 * token bids are fewer than half.
 */
const SCREEN_TOKEN_FRACTION = 0.02;

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function screenOutliers(samples: Sample[]): { kept: Sample[]; removed: Sample[]; typicalPrice: number } {
  const logs = samples.map((s) => Math.log(s.price));
  const center = medianOf(logs);
  const typicalPrice = Math.exp(center);
  if (samples.length < SCREEN_MIN_SAMPLES) return { kept: samples, removed: [], typicalPrice };

  // Token bids go first, so they cannot stretch the spread used to judge the rest.
  const tokens = samples.filter((s) => s.price < typicalPrice * SCREEN_TOKEN_FRACTION);
  const rest = samples.filter((s) => s.price >= typicalPrice * SCREEN_TOKEN_FRACTION);
  const restLogs = rest.map((s) => Math.log(s.price));
  const restCenter = medianOf(restLogs);
  const spread = Math.max(1.4826 * medianOf(restLogs.map((l) => Math.abs(l - restCenter))), SCREEN_MIN_SPREAD);
  const kept: Sample[] = [];
  const removed: Sample[] = [];
  rest.forEach((s, i) => {
    const away = (restLogs[i] - restCenter) / spread;
    if (away < -SCREEN_MAX_DEVIATIONS_LOW || away > SCREEN_MAX_DEVIATIONS_HIGH) removed.push(s);
    else kept.push(s);
  });
  if (removed.length >= rest.length * SCREEN_MAX_REMOVED_SHARE) {
    return { kept: rest, removed: tokens, typicalPrice };
  }
  return { kept, removed: [...tokens, ...removed], typicalPrice };
}

function computeStats(pairs: { price: number; qty: number }[]): StatRow {
  const sorted = [...pairs].sort((a, b) => a.price - b.price);

  let trimmed = sorted;
  if (sorted.length >= MIN_SAMPLES_FOR_TRIM) {
    const trim = Math.floor(sorted.length * OUTLIER_TRIM_PCT);
    if (trim > 0) trimmed = sorted.slice(trim, sorted.length - trim);
  }

  const prices = trimmed.map((p) => p.price);
  const totalQty = trimmed.reduce((s, p) => s + p.qty, 0);
  const totalCost = trimmed.reduce((s, p) => s + p.price * p.qty, 0);

  const mid = Math.floor(prices.length / 2);
  const median =
    prices.length % 2 === 0
      ? (prices[mid - 1] + prices[mid]) / 2
      : prices[mid];

  return {
    count: trimmed.length,
    weightedAvg: round2(totalQty > 0 ? totalCost / totalQty : 0),
    median: round2(median),
    low: round2(prices[0]),
    high: round2(prices[prices.length - 1]),
  };
}

export interface EstimateReport {
  report: MasterCatalogStat[];
  /** Rows with no dictionary match yet AND no Ignored decision — genuinely need review. */
  reviewCount: number;
  /** Rows explicitly marked Ignored (no match exists) — will never resolve, not a backlog. */
  ignoredCount: number;
  /** Priced rows left out because the bid's unit differs from the catalog item's unit. */
  unitMismatchCount: number;
  unitMismatches: UnitMismatch[];
  /** Bids thrown out because their price is far from the item's other bids (see screenOutliers). */
  outlierCount: number;
  outliers: OutlierBid[];
  /** Lines left out because they mix up an inlet stage with a whole inlet (see lib/inletScope.ts). */
  scopeConflicts: ScopeConflict[];
  /** Monthly rows for the core catalog items (Master_Catalog.Core), for the Price_History table. */
  history: PriceHistoryRow[];
  /** The RCB box price curve and what it gives for each size; null when there is too little to fit. */
  boxCurve: BoxCurveSummary | null;
}

/**
 * Port of notebook Chunk 5: resolve → clean → dedupe → group → outlier screen → leave out small jobs
 * (lib/jobSize.ts) → stats and recommended price → merge onto catalog. `asOf` (YYYY-MM-DD) is "today" for the recency weighting.
 */
export function computeEstimateReport(
  bidHistory: BidHistoryRow[],
  dictionaryMap: Map<string, string>,
  masterCatalog: MasterCatalogRecord[],
  ignoredDescriptions: Set<string>,
  asOf: string,
): EstimateReport {
  let reviewCount = 0;
  let ignoredCount = 0;
  let unitMismatchCount = 0;
  const catalogById = new Map(masterCatalog.map((c) => [c.id, c]));
  const mismatchGroups = new Map<string, UnitMismatch>();
  const conflictGroups = new Map<string, ScopeConflict>();
  const leftOut = new Map<string, number>();
  const seenDupeKeys = new Set<string>();
  const groups = new Map<string, Sample[]>();
  const accepted: AcceptedLine[] = [];

  // The dedupe below keeps the first line seen per project+contractor+item+price, so the
  // order must be fixed: oldest ingested row (lowest id) wins, the same on every run.
  const ordered = [...bidHistory].sort((a, b) => a.id - b.id);

  for (const row of ordered) {
    if (!Number.isFinite(row.price) || row.price <= 0) continue;
    if (!Number.isFinite(row.qty)) continue;

    const masterItem = resolveMasterItem(row.originalDescription, dictionaryMap);
    if (masterItem === REVIEW) {
      if (ignoredDescriptions.has(normalizeDescription(row.originalDescription))) {
        ignoredCount++;
      } else {
        reviewCount++;
      }
      continue;
    }

    // A line with no quantity bids no work (contract-clause lines such as a per-day bonus or a
    // damage deduct are listed at qty 0), so its price says nothing about unit cost. Skipped here,
    // after the review/ignored counting above, so those banner counts stay accurate.
    if (row.qty <= 0) continue;

    // A price per LF and a price per EA are different scales, so averaging them together
    // would skew the item. Rows whose unit disagrees with the catalog are left out and reported.
    const catalogItem = catalogById.get(masterItem);
    if (catalogItem && unitsConflict(row.unit, catalogItem.standardUnit)) {
      unitMismatchCount++;
      const groupKey = `${masterItem}|${normalizeUnit(row.unit)}`;
      const group = mismatchGroups.get(groupKey);
      if (group) group.rows++;
      else {
        mismatchGroups.set(groupKey, {
          masterItem: catalogItem.masterItemName,
          catalogUnit: catalogItem.standardUnit,
          bidUnit: normalizeUnit(row.unit),
          rows: 1,
        });
      }
      continue;
    }

    // A stage of an inlet is never priced as a whole one, or the reverse, and a trenchless box never
    // as an open-cut one, however it was matched.
    const conflict = catalogItem ? scopeConflict(row.originalDescription, catalogItem.masterItemName) : null;
    if (catalogItem && conflict) {
      const groupKey = `${masterItem}|${normalizeDescription(row.originalDescription)}`;
      const group = conflictGroups.get(groupKey);
      if (group) group.rows++;
      else {
        conflictGroups.set(groupKey, {
          masterItem: catalogItem.masterItemName,
          description: row.originalDescription,
          reason: conflict,
          rows: 1,
        });
      }
      leftOut.set(masterItem, (leftOut.get(masterItem) ?? 0) + 1);
      continue;
    }

    const dupeKey = `${row.projectName ?? ""}|${row.contractor}|${masterItem}|${row.price}`;
    if (seenDupeKeys.has(dupeKey)) continue;
    seenDupeKeys.add(dupeKey);

    const date = parseBidDate(row.bidDate);
    const group = groups.get(masterItem);
    const pair = {
      price: row.price,
      qty: row.qty,
      projectName: row.projectName ?? "",
      contractor: row.contractor,
      date,
    };
    if (group) group.push(pair);
    else groups.set(masterItem, [pair]);
    accepted.push({
      projectName: row.projectName ?? "",
      contractor: row.contractor,
      itemId: masterItem,
      price: row.price,
      qty: row.qty,
      date: date ?? undefined,
    });
  }

  // Split bids (excavate line + haul/place line) become one all-in sample for the all-in item.
  const combinedCounts = new Map<string, number>();
  for (const line of combineSplitBids(accepted, masterCatalog)) {
    const pair = {
      price: line.price,
      qty: line.qty,
      projectName: line.projectName,
      contractor: line.contractor,
      date: line.date ?? null,
    };
    const group = groups.get(line.itemId);
    if (group) group.push(pair);
    else groups.set(line.itemId, [pair]);
    combinedCounts.set(line.itemId, (combinedCounts.get(line.itemId) ?? 0) + 1);
  }

  const calcResults = new Map<string, StatRow>();
  const recommendations = new Map<string, ReturnType<typeof recommend>>();
  const statsWindows = new Map<string, string>();
  const history: PriceHistoryRow[] = [];
  const outliers: OutlierBid[] = [];
  const outlierCounts = new Map<string, number>();
  const boxItems = new Map<string, BoxSize>();
  for (const item of masterCatalog) {
    const size = parseBoxItem(item.masterItemName);
    if (size && !item.excludeFromStats && normalizeUnit(item.standardUnit) === "LF") boxItems.set(item.id, size);
  }
  const boxBids: BoxBid[] = [];
  const totals = jobTotals(bidHistory, dictionaryMap, masterCatalog);
  const jobSize = new Map<string, { leftOut: number; note: string }>();
  for (const [masterItem, samples] of groups) {
    const item = catalogById.get(masterItem);
    // Allowance items are not priced at all, so there is nothing to screen.
    const { kept, removed, typicalPrice } = item?.excludeFromStats
      ? { kept: samples, removed: [], typicalPrice: 0 }
      : screenOutliers(samples);
    for (const s of removed) {
      outliers.push({
        masterItem: item?.masterItemName ?? masterItem,
        unit: item?.standardUnit ?? "",
        projectName: s.projectName,
        contractor: s.contractor,
        price: round2(s.price),
        qty: s.qty,
        typicalPrice: round2(typicalPrice),
      });
    }
    if (removed.length > 0) outlierCounts.set(masterItem, removed.length);
    const boxSize = boxItems.get(masterItem);
    if (boxSize) {
      for (const s of kept) boxBids.push({ ...boxSize, price: s.price, date: s.date, projectName: s.projectName });
    }
    // Core items are priced from typical-size jobs; allowance items are not priced at all.
    const sized = item && !item.excludeFromStats
      ? applyJobSize(item.masterItemName, kept, totals)
      : { samples: kept, leftOut: 0, note: "" };
    jobSize.set(masterItem, sized);
    // Count / average / median / low / high come from the recent window, not all history.
    const recent = recentWindow(sized.samples, asOf);
    calcResults.set(masterItem, computeStats(recent.samples));
    statsWindows.set(masterItem, recent.label);
    if (!item?.excludeFromStats) {
      recommendations.set(masterItem, recommend(sized.samples, asOf));
      if (item?.core) {
        for (const m of monthlyHistory(sized.samples, asOf)) {
          history.push({
            key: `${masterItem}|${m.month.slice(0, 7)}`,
            recordId: masterItem,
            masterItem: item.masterItemName,
            month: m.month,
            bids: m.bids,
            projects: m.projects,
            median: m.median,
            p25: m.p25,
            p75: m.p75,
            recommended: m.recommended,
            confidence: m.confidence,
          });
        }
      }
    }
  }
  // Box sizes are priced from one curve over concrete area, blended with each size's own bids.
  const curve = fitBoxCurve(boxBids, asOf);
  const boxPrices = new Map<string, { curve: number; own: number | null }>();
  if (curve) {
    for (const [id, size] of boxItems) {
      const own = recommendations.get(id) ?? recommend([], asOf);
      const fromCurve = curvePrice(curve, size);
      const price = round2(blendWithCurve(fromCurve, own.price, own.projects));
      const area = `${concreteSqFt(size).toFixed(1)} sq ft of concrete`;
      const basis =
        own.price === null
          ? `Box curve $${Math.round(fromCurve)} (${area}); no bids of its own`
          : `Box curve $${Math.round(fromCurve)} (${area}) blended with own bids $${Math.round(own.price)} (own counts ${Math.round(ownShare(own.projects) * 100)}%): ${own.basis}`;
      recommendations.set(id, { ...own, price, basis });
      boxPrices.set(id, { curve: round2(fromCurve), own: own.price });
    }
  }
  history.sort((a, b) => a.masterItem.localeCompare(b.masterItem) || a.month.localeCompare(b.month));
  outliers.sort((a, b) => a.masterItem.localeCompare(b.masterItem) || a.price - b.price);

  const report: MasterCatalogStat[] = masterCatalog.map((item) => {
    const stats = calcResults.get(item.id);
    const rec = recommendations.get(item.id) ?? recommend([], asOf);
    return {
      recordId: item.id,
      masterItem: item.masterItemName,
      standardUnit: item.standardUnit,
      category: item.category,
      count: stats?.count ?? 0,
      weightedAvg: item.excludeFromStats ? null : stats?.weightedAvg ?? null,
      median: item.excludeFromStats ? null : stats?.median ?? null,
      low: item.excludeFromStats ? null : stats?.low ?? null,
      high: item.excludeFromStats ? null : stats?.high ?? null,
      excludeFromStats: item.excludeFromStats,
      combinedCount: combinedCounts.get(item.id) ?? 0,
      outliersRemoved: outlierCounts.get(item.id) ?? 0,
      smallJobBidsLeftOut: jobSize.get(item.id)?.leftOut ?? 0,
      recommendedPrice: rec.price,
      priceBids: rec.bids,
      priceCheck: "",
      curvePrice: boxPrices.get(item.id)?.curve ?? null,
      ownPrice: boxPrices.get(item.id)?.own ?? null,
      priceP25: rec.p25,
      priceP75: rec.p75,
      priceConfidence: rec.confidence,
      statsWindow: statsWindows.get(item.id) ?? "",
      priceBasis: item.excludeFromStats
        ? "Allowance item: not priced"
        : [
            rec.basis,
            jobSize.get(item.id)?.note,
            statsWindows.has(item.id) ? `table stats from ${statsWindows.get(item.id)}` : "",
          ]
            .filter(Boolean)
            .join("; "),
      latestBidDate: rec.latestBidDate,
      core: item.core,
      manualOverride: item.manualOverride,
    };
  });

  const checks = priceChecks(report, masterCatalog, leftOut);
  for (const row of report) row.priceCheck = checks.get(row.recordId) ?? "";

  let boxCurve: BoxCurveSummary | null = null;
  if (curve) {
    const bySize = new Map([...boxItems].map(([id, size]) => [boxLabel(size), id]));
    boxCurve = {
      ...curve,
      table: listedSizes([...boxItems.values()]).map((size) => {
        const id = bySize.get(boxLabel(size));
        const rec = id ? recommendations.get(id) : undefined;
        const sqFt = concreteSqFt(size);
        const fromCurve = curvePrice(curve, size);
        return {
          size: boxLabel(size),
          sqFt: round2(sqFt),
          curvePrice: round2(fromCurve),
          catalogItem: id ? (catalogById.get(id)?.masterItemName ?? null) : null,
          bids: rec?.bids ?? 0,
          projects: rec?.projects ?? 0,
          ownPrice: id ? (boxPrices.get(id)?.own ?? null) : null,
          price: rec?.price ?? round2(fromCurve),
          stretched: sqFt < curve.minSqFt || sqFt > curve.maxSqFt,
        };
      }),
    };
  }

  const scopeConflicts = [...conflictGroups.values()].sort(
    (a, b) => a.masterItem.localeCompare(b.masterItem) || b.rows - a.rows,
  );
  const unitMismatches = [...mismatchGroups.values()].sort((a, b) => b.rows - a.rows);
  return {
    report,
    reviewCount,
    ignoredCount,
    unitMismatchCount,
    unitMismatches,
    outlierCount: outliers.length,
    outliers,
    scopeConflicts,
    history,
    boxCurve,
  };
}
