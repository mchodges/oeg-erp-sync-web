/**
 * Small jobs are left out of the prices of core items, because they bid noticeably higher than the
 * typical job a PCE is written for. The test is on the JOB, not the line: add up everything of one
 * trade on the bid tab (all sizes together); if it reaches the trade's minimum, every one of that
 * job's prices for the trade counts, however small the line. Each trade is tested on its own.
 *
 * The quantity on a single line was tested too and made no real difference to unit prices.
 */
import type { BidHistoryRow } from "./supabase";
import type { MasterCatalogRecord } from "./airtablePricing";
import { normalizeDescription } from "./normalizeText";
import { SOLID_MIN_PROJECTS } from "./recommendedPrice";
import { unitsConflict } from "./units";

/** With fewer qualifying projects than this, an item keeps all its bids, small jobs included. */
export const JOB_SIZE_MIN_PROJECTS = SOLID_MIN_PROJECTS;

export interface Trade {
  id: "storm" | "water" | "sanitary" | "paving" | "excavation";
  /** What is added up on the job, for the basis text: "1,000 LF of storm pipe". */
  measure: string;
  unit: "LF" | "SY" | "CY";
  minimum: number;
  /** Which prices the rule applies to, in words (About tab). */
  covers: string;
  /** Catalog items whose quantities are added up to size the job. */
  counts: RegExp;
  /** Catalog items whose prices leave out jobs under the minimum. */
  prices: RegExp;
}

// Catalog item names, as written in Master_Catalog. A renamed item that stops matching simply
// goes back to using all its bids.
const STORM_PIPE = String.raw`\d+-Inch, (?:CLIII R\/G, RCP Storm Sewer|HPP Storm Sewer|CLIII, R\/G RCP Inlet Lead)`;
const STORM_STRUCTURES = String.raw`Standard Type "[^"]+" Inlet(?: - Stage [12])?|Standard Type "C" Manhole \(.*`;
const WATER_LINE = String.raw`\d+-Inch C-900, PVC (?:Water Line|Restrained Joint Waterline)`;
const SANITARY_MAIN = String.raw`\d+-Inch (?:\S+ )?(?:SDR-26,|C900-DR18) PVC Sanitary Sewer.*`;

const whole = (pattern: string) => new RegExp(`^(?:${pattern})$`, "i");

export const TRADES: Trade[] = [
  {
    id: "storm",
    measure: "storm pipe",
    unit: "LF",
    minimum: 1000,
    covers: "RCP and HPP storm pipe, inlet leads, inlets, storm manholes",
    // RCBs and CGMP outfalls help size the job but are priced from all their own bids.
    counts: whole(String.raw`${STORM_PIPE}|.*RCB Storm Sewer|\d+-Inch, CGMP Storm Sewer\s+Outfall`),
    prices: whole(`${STORM_PIPE}|${STORM_STRUCTURES}`),
  },
  {
    id: "water",
    measure: "water line",
    unit: "LF",
    minimum: 1000,
    covers: "C-900 water lines",
    counts: whole(WATER_LINE),
    prices: whole(WATER_LINE),
  },
  {
    id: "sanitary",
    measure: "sanitary main",
    unit: "LF",
    minimum: 1000,
    covers: "PVC sanitary mains and manholes",
    counts: whole(SANITARY_MAIN),
    prices: whole(String.raw`${SANITARY_MAIN}|Standard \d+-Foot Diameter Manhole`),
  },
  {
    id: "paving",
    measure: "concrete pavement",
    unit: "SY",
    minimum: 5000,
    covers: "6-inch concrete pavement",
    counts: whole(String.raw`\d+-Inch Reinforced Concrete Pavement`),
    prices: whole("6-Inch Reinforced Concrete Pavement"),
  },
  {
    id: "excavation",
    measure: "basin excavation",
    unit: "CY",
    minimum: 25000,
    covers: "on-site basin excavation",
    // The haul/place line moves the same dirt as the excavate line, so it is not added again.
    counts: whole(String.raw`Basin Excavation On-Site.*|Basin Excavation Only.*`),
    prices: whole(String.raw`Basin Excavation On-Site.*|Basin Excavation Only.*|Basin Haul.*`),
  },
];

export function pricedTrade(itemName: string): Trade | null {
  return TRADES.find((t) => t.prices.test(itemName.trim())) ?? null;
}

export function describeMinimum(trade: Trade): string {
  return `${trade.minimum.toLocaleString("en-US")} ${trade.unit} of ${trade.measure}`;
}

function jobKey(projectName: string | null): string {
  return (projectName ?? "").trim().toLowerCase();
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Each job's total quantity per trade. */
export type JobTotals = Map<Trade["id"], Map<string, number>>;

/**
 * Every bidder lists the job's quantities, so each contractor's lines are added up and the middle
 * of those totals is the job's size; a bidder who left lines blank does not shrink the job.
 */
export function jobTotals(
  bidHistory: BidHistoryRow[],
  dictionaryMap: Map<string, string>,
  masterCatalog: MasterCatalogRecord[],
): JobTotals {
  const catalogById = new Map(masterCatalog.map((c) => [c.id, c]));
  const byContractor = new Map<Trade["id"], Map<string, Map<string, number>>>(TRADES.map((t) => [t.id, new Map()]));

  for (const row of bidHistory) {
    if (!(row.price > 0) || !(row.qty > 0)) continue;
    const item = catalogById.get(dictionaryMap.get(normalizeDescription(row.originalDescription)) ?? "");
    if (!item || unitsConflict(row.unit, item.standardUnit)) continue;
    for (const trade of TRADES) {
      if (!trade.counts.test(item.masterItemName.trim())) continue;
      const jobs = byContractor.get(trade.id)!;
      const job = jobKey(row.projectName);
      const contractors = jobs.get(job) ?? new Map<string, number>();
      contractors.set(row.contractor, (contractors.get(row.contractor) ?? 0) + row.qty);
      jobs.set(job, contractors);
    }
  }

  return new Map(
    [...byContractor].map(([id, jobs]) => [
      id,
      new Map([...jobs].map(([job, contractors]) => [job, medianOf([...contractors.values()])])),
    ]),
  );
}

export interface JobSizeResult<T> {
  /** The bids to price from. */
  samples: T[];
  /** Bids left out because their job is under the minimum. */
  leftOut: number;
  /** Text for the item's price basis; "" when the rule changed nothing. */
  note: string;
}

export function applyJobSize<T extends { projectName: string }>(
  itemName: string,
  samples: T[],
  totals: JobTotals,
): JobSizeResult<T> {
  const trade = pricedTrade(itemName);
  if (!trade) return { samples, leftOut: 0, note: "" };
  const jobs = totals.get(trade.id)!;
  const big = samples.filter((s) => (jobs.get(jobKey(s.projectName)) ?? 0) >= trade.minimum);
  const leftOut = samples.length - big.length;
  if (leftOut === 0) return { samples, leftOut: 0, note: "" };
  if (new Set(big.map((s) => jobKey(s.projectName))).size < JOB_SIZE_MIN_PROJECTS) {
    return {
      samples,
      leftOut: 0,
      note: `small jobs included (under ${JOB_SIZE_MIN_PROJECTS} projects reach ${describeMinimum(trade)})`,
    };
  }
  return {
    samples: big,
    leftOut,
    note: `${leftOut} bid${leftOut === 1 ? "" : "s"} left out from jobs under ${describeMinimum(trade)}`,
  };
}
