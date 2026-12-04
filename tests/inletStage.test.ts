import { test } from "node:test";
import assert from "node:assert/strict";
import { isInletItem, lineScope, scopeConflict } from "../lib/inletScope";
import { computeEstimateReport } from "../lib/pricingMath";
import { buildTrendData } from "../lib/trends";
import { normalizeDescription } from "../lib/normalizeText";
import type { MasterCatalogRecord } from "../lib/airtablePricing";
import type { BidHistoryRow } from "../lib/supabase";

const BB = 'Standard Type "BB" Inlet';
const BB1 = `${BB} - Stage 1`;
const BB2 = `${BB} - Stage 2`;

// Wording taken from the bid tabs that were matched to whole inlets.
const STAGE_1_LINES = [
  'STAGE I - REINFORCED CONCRETE "B-B" INLET, (5\' OPENING), INCLUDES INLET PROTECTION BARRIER FOR STAGE I INLET, ALL DEPTHS',
  'Furnish and Install Stage I Type "B-B" Inlet, All Depths, Complete in Place.',
  "STAGE I - REINF CONC TYPE C-1 INLET, INLET PROTECTION BARRIER FOR STAGE I INLET, ALL DEPTHS",
  "STAGE I- REINFORCED CONCRETE 10' H-2 INLET, INCL INLET PROTECTION BARRIER FOR STAGE I INLET, ALL DEPTHS",
  'Standard Type "E" Inlet, ALL DEPTHS, complete in place; Stage 1 (40% of total)',
  'Lower portion "H-2" inlets, complete in place.',
  'Type "C" Inlet 1st Stage',
  "TYPE C INLET, STAGE ONE",
];
const STAGE_2_LINES = [
  'STAGE II - REINFORCED CONCRETE "B-B" INLET, (5\' OPENING), ALL DEPTHS',
  'Furnish and Install Stage II Type "B-B" Inlet with Grate, All Depths, Complete in Place.',
  // The trap: a Stage II line that mentions Stage I only in the barrier phrase.
  "STAGE II - REINF CONC TYPE C-1 INLET, INLET PROTECTION BARRIER FOR STAGE I INLET, ALL DEPTHS",
  "STAGE II- REINFORCED CONCRETE 10' H-2 INLET, ALL DEPTHS",
  "STAGE II - REINFORCED CONCRETE H-2 INLET, INCLUDES INLET PROTECTION BARRIER FOR STAGE I INLET, ALL DEPTHS",
  'Standard Type "C-2A" Inlet, ALL DEPTHS, complete in place; Stage 2 (60% of total)',
  'Upper portion "H-2" inlets, complete in place.',
  'Type "C" Inlet, 2nd Stage',
  "TYPE C INLET STAGE 2",
  // Names Stage One only as the thing it is built on.
  "CONSTRUCT 5 FT X 5 FT BOX C-2A STRM SWR INLET TOP ON EXISTING STAGE ONE INLET STRUCTURE, FURN/ INSTALL",
];
const WHOLE_LINES = [
  'Standard City of Manvel Type "C" Storm Sewer Inlet (furnish and install, complete in place)',
  "TYPE C INLET STANDARD DEPTH",
  'Type "BB" Inlet, including inlet protection barrier for Stage I inlet',
  'Type "BB" Inlet, includes Stage I inlet protection barrier',
  'Type "BB" Inlet with Inlet Protection Barrier Stage I and Stage II',
  'Type "BB" Inlet, Stage I and II, complete in place',
  'Type "C" Inlet, to be installed during Stage 1 of the construction',
  "INLET (PRECAST) (TYPE BB, STANDARD DEPTH)",
];

test("reads the stage a line names", () => {
  for (const d of STAGE_1_LINES) assert.equal(lineScope(d), "stage1", d);
  for (const d of STAGE_2_LINES) assert.equal(lineScope(d), "stage2", d);
  for (const d of WHOLE_LINES) assert.equal(lineScope(d), "whole", d);
  assert.equal(lineScope("TYPE C INLET (40% OF TOTAL)"), "partial");
});

test("a stage line cannot go to a whole inlet", () => {
  for (const d of [...STAGE_1_LINES, ...STAGE_2_LINES]) assert.ok(scopeConflict(d, BB), d);
  for (const d of WHOLE_LINES) assert.equal(scopeConflict(d, BB), null, d);
});

test("a whole or wrong-stage line cannot go to a stage item", () => {
  for (const d of WHOLE_LINES) assert.ok(scopeConflict(d, BB1), d);
  for (const d of STAGE_1_LINES) {
    assert.equal(scopeConflict(d, BB1), null, d);
    assert.ok(scopeConflict(d, BB2), d);
  }
  for (const d of STAGE_2_LINES) assert.equal(scopeConflict(d, BB2), null, d);
});

test("barriers, leads and unrelated items are left alone", () => {
  assert.equal(isInletItem("Inlet Protection Barrier"), false);
  assert.equal(isInletItem("24-Inch, CLIII, R/G RCP Inlet Lead"), false);
  assert.equal(isInletItem("Mobilization"), false);
  assert.equal(scopeConflict("INLET PROTECTION BARRIER- STAGE II", "Inlet Protection Barrier"), null);
  assert.equal(scopeConflict("Permit fee (1% of total construction cost)", "Permits"), null);
});

// ── Pricing ─────────────────────────────────────────────────────────────────

function item(id: string, name: string, combinesInto = ""): MasterCatalogRecord {
  return {
    id, masterItemName: name, standardUnit: "EA", category: "", excludeFromStats: false,
    combinesInto, matchNotes: "", core: false, manualOverride: null,
  };
}
const catalog = [item("whole", BB), item("s1", BB1, "whole"), item("s2", BB2, "whole")];

let nextId = 1;
function bid(project: string, description: string, price: number, contractor = "Acme"): BidHistoryRow {
  return {
    id: nextId++, projectName: project, bidDate: "11/01/2026", contractor,
    originalDescription: description, qty: 2, unit: "EA", price,
  } as BidHistoryRow;
}

const WHOLE_LINE = 'Type "BB" Inlet';
const S1 = STAGE_1_LINES[1];
const S2 = STAGE_2_LINES[1];

function dictionary(entries: [string, string][]): Map<string, string> {
  return new Map(entries.map(([d, id]) => [normalizeDescription(d), id]));
}

const bids = [
  bid("P1", WHOLE_LINE, 3600),
  bid("P2", S1, 1300),
  bid("P2", S2, 2200),
  bid("P3", S1, 1100), // no Stage 2 from this contractor
];

function priceOf(map: Map<string, string>) {
  const result = computeEstimateReport(bids, map, catalog, new Set(), "2026-12-04");
  return { result, row: (id: string) => result.report.find((r) => r.recordId === id)! };
}

test("stage lines matched to the whole item are left out and reported", () => {
  const { result, row } = priceOf(dictionary([[WHOLE_LINE, "whole"], [S1, "whole"], [S2, "whole"]]));
  assert.equal(row("whole").recommendedPrice, 3600);
  assert.equal(row("whole").priceBids, 1);
  assert.equal(result.scopeConflicts.reduce((n, c) => n + c.rows, 0), 3);
  assert.match(row("whole").priceCheck, /3 bid lines left out/);
});

test("matched to the stage items, only a complete pair becomes a whole-inlet sample", () => {
  const { result, row } = priceOf(dictionary([[WHOLE_LINE, "whole"], [S1, "s1"], [S2, "s2"]]));
  assert.equal(result.scopeConflicts.length, 0);
  assert.equal(row("whole").priceBids, 2); // the whole bid plus P2's pair; P3's lone stage adds nothing
  assert.equal(row("whole").combinedCount, 1);
  assert.equal(row("s1").priceBids, 2);
});

test("the trends leave out the same lines", () => {
  const trends = buildTrendData(bids, dictionary([[WHOLE_LINE, "whole"], [S1, "whole"], [S2, "whole"]]), catalog);
  assert.deepEqual(trends.items.find((i) => i.id === "whole")!.bids.map((b) => b.price), [3600]);
});

// ── Warnings ────────────────────────────────────────────────────────────────

function many(description: string, price: number, count: number): BidHistoryRow[] {
  return Array.from({ length: count }, (_, i) => bid(`Q${i}`, description, price + i, `C-${description}`));
}
const map = dictionary([[WHOLE_LINE, "whole"], [S1, "s1"], [S2, "s2"]]);

function checkFor(rows: BidHistoryRow[]): string {
  return computeEstimateReport(rows, map, catalog, new Set(), "2026-12-04").report[0].priceCheck;
}

test("flags a whole inlet well under its stages", () => {
  const rows = [...many(WHOLE_LINE, 2500, 12), ...many(S1, 1300, 12), ...many(S2, 2200, 12)];
  assert.match(checkFor(rows), /below Stage 1 \+ Stage 2/);
});

test("says nothing when the whole inlet agrees with its stages, or a stage is thin", () => {
  assert.equal(checkFor([...many(WHOLE_LINE, 3500, 12), ...many(S1, 1300, 12), ...many(S2, 2200, 12)]), "");
  assert.equal(checkFor([...many(WHOLE_LINE, 2500, 12), ...many(S1, 1300, 3), ...many(S2, 2200, 12)]), "");
});

test("flags a whole inlet whose bids form two groups", () => {
  assert.match(checkFor([...many(WHOLE_LINE, 1400, 6), ...many(WHOLE_LINE.toUpperCase(), 3500, 6)].map((r) => ({
    ...r,
    originalDescription: WHOLE_LINE,
  }))), /spread widely/);
});
