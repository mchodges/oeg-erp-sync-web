/**
 * Prices for reinforced concrete box (RCB) storm sewer. There are too many sizes for each to be bid
 * often enough to price on its own, so one curve is fitted across all of them:
 *
 *   price per LF = base + rate x concrete cross-section (sq ft)
 *
 * and each size's price blends the curve with that size's own bids, which count for more the more
 * projects have bid it. In replays of the bids on hand, concrete area predicted prices better than
 * the size of the opening, and the curve predicted a new project better than a size's own bids did.
 */
import { HALF_LIFE_MONTHS } from "./recommendedPrice";

/** The curve counts as much as this many projects: a size bid on 3 projects is half curve, half its own bids. */
export const CURVE_WEIGHT_PROJECTS = 3;
/** A size whose own price is this far from the curve is flagged for a look. */
export const CURVE_GAP_SHARE = 0.25;
/** The curve is only fitted when there are at least this many (size, project) prices, over this many sizes. */
export const CURVE_MIN_POINTS = 10;
export const CURVE_MIN_SIZES = 5;

const DAYS_PER_MONTH = 30.4;
/** An undated bid is treated as this old (months), as in lib/recommendedPrice.ts. */
const UNDATED_AGE_MONTHS = 12;

/**
 * Wall and slab thickness (inches) by span (ft): TxDOT precast single box standards SCP-3 to SCP-12
 * (ASTM C1577), for 2 ft of fill or more. The 11 ft span was not checked against a sheet; it follows
 * the pattern of its neighbours.
 */
const WALL_INCHES: Record<number, number> = { 3: 4, 4: 5, 5: 6, 6: 7, 7: 8, 8: 8, 9: 9, 10: 10, 11: 11, 12: 12 };

/** Rises TxDOT draws for each span: the sizes listed in the curve table. */
const STANDARD_RISES: Record<number, [number, number]> = {
  3: [2, 3],
  4: [2, 4],
  5: [2, 5],
  6: [2, 6],
  7: [3, 7],
  8: [3, 8],
  9: [4, 9],
  10: [4, 10],
  12: [4, 12],
};

export interface BoxSize {
  span: number;
  rise: number;
}

/** The size of an RCB storm sewer catalog item ("8'x5', CLIII R/G, RCB Storm Sewer"), or null for anything else. */
export function parseBoxItem(itemName: string): BoxSize | null {
  const m = /^\s*(\d{1,2})\s*['’]\s*x\s*(\d{1,2})\s*['’].*\bRCB\b/i.exec(itemName);
  if (!m) return null;
  const span = Number(m[1]);
  const rise = Number(m[2]);
  return WALL_INCHES[span] && rise > 0 ? { span, rise } : null;
}

export function boxLabel({ span, rise }: BoxSize): string {
  return `${span}'x${rise}'`;
}

/**
 * Concrete in the cross-section, in square feet: walls and slabs around the opening plus the four
 * corner haunches (each as wide as the wall). At 150 lb per cubic foot this reproduces the section
 * weights printed on the TxDOT sheets.
 */
export function concreteSqFt({ span, rise }: BoxSize): number {
  const t = WALL_INCHES[span] / 12;
  return (span + 2 * t) * (rise + 2 * t) - span * rise + 2 * t * t;
}

/** Trenchless and jacked boxes cost several times open-cut ones, so they never price an open-cut item. */
export function isTrenchlessLine(description: string): boolean {
  return /trenchless|tunnel|\bjack(?:ed|ing)?\b|\bbor(?:e|ed|ing)\b/i.test(description);
}

export interface BoxBid extends BoxSize {
  price: number;
  /** Bid date as YYYY-MM-DD, or null when the bid tab had none. */
  date: string | null;
  projectName: string;
}

export interface BoxCurve {
  base: number;
  perSqFt: number;
  /** (size, project) prices the curve was fitted to. */
  points: number;
  sizes: number;
  projects: number;
  /** Typical gap between a project's price and the curve, as a share (0.1 = 10%). */
  medianMiss: number;
  /** Smallest and largest concrete area with a bid; outside this the curve is stretched. */
  minSqFt: number;
  maxSqFt: number;
}

interface Point {
  x: number;
  y: number;
  w: number;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  return Date.UTC(y, m - 1, d) / 86_400_000;
}

/**
 * The line with the smallest weighted total of absolute misses, so a few unusual jobs cannot tilt
 * it. Such a line always passes through two of the points, so every pair is tried.
 */
function leastAbsoluteLine(points: Point[]): { base: number; slope: number } | null {
  let best: { base: number; slope: number; miss: number } | null = null;
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const a = points[i];
      const b = points[j];
      if (a.x === b.x) continue;
      const slope = (b.y - a.y) / (b.x - a.x);
      const base = a.y - slope * a.x;
      let miss = 0;
      for (const p of points) miss += p.w * Math.abs(p.y - base - slope * p.x);
      if (!best || miss < best.miss) best = { base, slope, miss };
    }
  }
  return best;
}

/**
 * Fits the curve as of `asOf` (YYYY-MM-DD). Each project counts once per size (the middle of its
 * bidders' prices), and recent projects count more, as in the recommended price. Returns null when
 * there is too little to fit, or the fit would price bigger boxes lower.
 */
export function fitBoxCurve(bids: BoxBid[], asOf: string): BoxCurve | null {
  const asOfDay = dayNumber(asOf);
  const groups = new Map<string, BoxBid[]>();
  for (const bid of bids) {
    const key = `${bid.span}x${bid.rise}|${bid.projectName.trim().toLowerCase()}`;
    const group = groups.get(key);
    if (group) group.push(bid);
    else groups.set(key, [bid]);
  }

  const points: Point[] = [];
  const sizes = new Set<string>();
  const projects = new Set<string>();
  for (const [key, group] of groups) {
    const date = group.reduce<string | null>((latest, b) => (b.date && (!latest || b.date > latest) ? b.date : latest), null);
    const age = date === null ? UNDATED_AGE_MONTHS : Math.max(0, (asOfDay - dayNumber(date)) / DAYS_PER_MONTH);
    points.push({
      x: concreteSqFt(group[0]),
      y: median(group.map((b) => b.price)),
      w: 0.5 ** (age / HALF_LIFE_MONTHS),
    });
    const [size, project] = key.split("|");
    sizes.add(size);
    projects.add(project);
  }
  if (points.length < CURVE_MIN_POINTS || sizes.size < CURVE_MIN_SIZES) return null;

  const line = leastAbsoluteLine(points);
  if (!line || line.slope <= 0) return null;
  const areas = points.map((p) => p.x);
  return {
    base: line.base,
    perSqFt: line.slope,
    points: points.length,
    sizes: sizes.size,
    projects: projects.size,
    medianMiss: median(points.map((p) => Math.abs((line.base + line.slope * p.x) / p.y - 1))),
    minSqFt: Math.min(...areas),
    maxSqFt: Math.max(...areas),
  };
}

export function curvePrice(curve: BoxCurve, size: BoxSize): number {
  return curve.base + curve.perSqFt * concreteSqFt(size);
}

/** How much of the final price comes from the size's own bids, given how many projects bid it. */
export function ownShare(projects: number): number {
  return projects / (projects + CURVE_WEIGHT_PROJECTS);
}

export function blendWithCurve(curve: number, own: number | null, projects: number): number {
  if (own === null || projects === 0) return curve;
  const share = ownShare(projects);
  return share * own + (1 - share) * curve;
}

/** Every size to list a curve price for: the TxDOT standard sizes plus any others given. */
export function listedSizes(extra: BoxSize[]): BoxSize[] {
  const sizes = new Map<string, BoxSize>();
  for (const [span, [from, to]] of Object.entries(STANDARD_RISES)) {
    for (let rise = from; rise <= to; rise++) sizes.set(`${span}x${rise}`, { span: Number(span), rise });
  }
  for (const s of extra) sizes.set(`${s.span}x${s.rise}`, { span: s.span, rise: s.rise });
  return [...sizes.values()].sort((a, b) => a.span - b.span || a.rise - b.rise);
}
