/**
 * Warnings shown beside a price that deserves a second look even when it has plenty of bids. They
 * never change a price. Written to Master_Catalog.Price_Check for the PCE_Lines Status column.
 */
import type { MasterCatalogStat } from "@/types";
import type { MasterCatalogRecord } from "./airtablePricing";
import { isInletItem, itemStage } from "./inletScope";
import { CURVE_GAP_SHARE, parseBoxItem } from "./boxCurve";

/** A whole inlet this far under its Stage 1 + Stage 2 prices is flagged. */
export const STAGE_GAP_SHARE = 0.1;
/** The gap is only judged when each stage item has at least this many bids. */
export const STAGE_GAP_MIN_BIDS = 10;
/** A whole inlet whose 75th percentile is this many times its 25th is flagged: it may hold two kinds of bid. */
export const WIDE_SPREAD_RATIO = 2;

function dollars(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

/**
 * Warning text per catalog record id; items with nothing to say are absent. `leftOut` counts the
 * bid lines the stage check removed from each item.
 */
export function priceChecks(
  report: MasterCatalogStat[],
  catalog: MasterCatalogRecord[],
  leftOut: Map<string, number>,
): Map<string, string> {
  const byId = new Map(report.map((r) => [r.recordId, r]));
  const checks = new Map<string, string>();

  for (const row of report) {
    const notes: string[] = [];
    const dropped = leftOut.get(row.recordId) ?? 0;
    if (dropped > 0) {
      const why = parseBoxItem(row.masterItem) ? "trenchless work matched to an open-cut box" : "stage and whole inlet mixed up";
      notes.push(`${dropped} bid line${dropped === 1 ? "" : "s"} left out: ${why}`);
    }

    // A box size priced by the curve: say so when it has no bids, or its own bids disagree with it.
    if (row.curvePrice !== null) {
      if (row.ownPrice === null) {
        notes.push("no bids of its own: priced from the box curve");
      } else {
        const gap = row.ownPrice / row.curvePrice - 1;
        if (Math.abs(gap) > CURVE_GAP_SHARE) {
          notes.push(
            `its own bids (${dollars(row.ownPrice)}) are ${Math.round(Math.abs(gap) * 100)}% ${gap > 0 ? "above" : "below"} the box curve (${dollars(row.curvePrice)})`,
          );
        }
      }
    }

    // The next two compare a whole inlet with its stages, so they need an inlet split into both.
    const stages = catalog.filter((c) => c.combinesInto === row.recordId && itemStage(c.masterItemName) !== null);
    if (isInletItem(row.masterItem) && stages.length === 2 && row.recommendedPrice !== null) {
      const parts = stages.map((s) => byId.get(s.id));
      if (parts.every((p) => p && p.recommendedPrice !== null && p.priceBids >= STAGE_GAP_MIN_BIDS)) {
        const sum = parts.reduce((total, p) => total + (p?.recommendedPrice ?? 0), 0);
        const short = 1 - row.recommendedPrice / sum;
        if (short > STAGE_GAP_SHARE) {
          notes.push(`${Math.round(short * 100)}% below Stage 1 + Stage 2 (${dollars(sum)})`);
        }
      }
      if (row.priceP25 && row.priceP75 && row.priceP75 / row.priceP25 >= WIDE_SPREAD_RATIO) {
        notes.push(`bids spread widely (${dollars(row.priceP25)} to ${dollars(row.priceP75)})`);
      }
    }

    if (notes.length > 0) checks.set(row.recordId, notes.join("; "));
  }
  return checks;
}
