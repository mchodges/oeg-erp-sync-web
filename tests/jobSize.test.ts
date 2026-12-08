import { test } from "node:test";
import assert from "node:assert/strict";
import { pricedTrade, TRADES } from "../lib/jobSize";
import { computeEstimateReport } from "../lib/pricingMath";
import { normalizeDescription } from "../lib/normalizeText";
import type { MasterCatalogRecord } from "../lib/airtablePricing";
import type { BidHistoryRow } from "../lib/supabase";

test("covers the core items, by their catalog names", () => {
  const expected: Record<string, string[]> = {
    storm: [
      "24-Inch, CLIII R/G, RCP Storm Sewer",
      "24-Inch, HPP Storm Sewer",
      "30-Inch, CLIII, R/G RCP Inlet Lead",
      'Standard Type "C-2A" Inlet',
      'Standard Type "BB" Inlet - Stage 2',
      'Standard Type "C" Manhole (24"-42")',
      'Standard Type "C" Manhole (48"-72") with Type "E" Inlet Top',
      'Standard Type "C" Manhole (78" and larger)',
    ],
    water: ["8-Inch C-900, PVC Water Line", "12-Inch C-900, PVC Restrained Joint Waterline"],
    sanitary: [
      "8-Inch SDR-26, PVC Sanitary Sewer (All Depths)",
      "8-Inch D2241 SDR-26, PVC Sanitary Sewer (for deep or shallow pipe)",
      "8-Inch C900-DR18 PVC Sanitary Sewer",
      "Standard 4-Foot Diameter Manhole",
    ],
    paving: ["6-Inch Reinforced Concrete Pavement"],
    excavation: [
      "Basin Excavation On-Site, All-In (Haul, Place, Compact)",
      "Basin Excavation Only (No Haul or Placement)",
      "Basin Haul, Spread and Compact Only (Placement of Excavated Material)",
    ],
  };
  for (const [trade, names] of Object.entries(expected)) {
    for (const name of names) assert.equal(pricedTrade(name)?.id, trade, name);
  }
});

test("leaves the other items alone", () => {
  for (const name of [
    "6'x4', CLIII R/G, RCB Storm Sewer",
    "24-Inch, RCP Storm Sewer, Trenchless Installation",
    "8-Inch Gate Valve with Box",
    "Service Leads - Short Side (single)",
    "Long Side Sanitary Sewer Service Lead w/ Stack",
    "6-Inch C-900, PVC Fire Hydrant Lead",
    "8-Inch PVC C905 Force Main",
    "8-Inch Reinforced Concrete Pavement",
    "Detention Basin Excavation Off-Site Disposal",
    "Inlet Protection Barrier",
    'Remove Type "E" Inlet Cover and Replace with Standard Manhole Cover',
  ]) {
    assert.equal(pricedTrade(name), null, name);
  }
  assert.equal(TRADES.length, 5);
});

function item(id: string, name: string, unit = "LF", core = false): MasterCatalogRecord {
  return {
    id, masterItemName: name, standardUnit: unit, category: "", excludeFromStats: false,
    combinesInto: "", matchNotes: "", core, manualOverride: null,
  };
}
const RCP24 = "24-Inch, CLIII R/G, RCP Storm Sewer";
const RCP36 = "36-Inch, CLIII R/G, RCP Storm Sewer";
const BOX = "6'x4', CLIII R/G, RCB Storm Sewer";
const catalog = [item("p24", RCP24, "LF", true), item("p36", RCP36), item("box", BOX)];
const dictionary = new Map(catalog.map((c) => [normalizeDescription(c.masterItemName), c.id]));

let nextId = 1;
function bid(project: string, description: string, qty: number, price: number, contractor = "Acme"): BidHistoryRow {
  return {
    id: nextId++, projectName: project, bidDate: "11/01/2026", contractor,
    originalDescription: description, qty, unit: "LF", price,
  } as BidHistoryRow;
}
const run = (rows: BidHistoryRow[]) => computeEstimateReport(rows, dictionary, catalog, new Set(), "2026-12-08");
const rowOf = (rows: BidHistoryRow[], id: string) => run(rows).report.find((r) => r.recordId === id)!;

// Four big jobs at $80, five small ones at $120.
const big = ["B1", "B2", "B3", "B4"].map((p) => bid(p, RCP24, 1500, 80));
const small = ["S1", "S2", "S3", "S4", "S5"].map((p) => bid(p, RCP24, 400, 120));

test("small jobs are left out of the price, the table stats and the history", () => {
  const result = run([...big, ...small]);
  const row = result.report.find((r) => r.recordId === "p24")!;
  assert.equal(row.recommendedPrice, 80);
  assert.equal(row.high, 80);
  assert.equal(row.priceBids, 4);
  assert.equal(row.smallJobBidsLeftOut, 5);
  assert.match(row.priceBasis, /5 bids left out from jobs under 1,000 LF of storm pipe/);
  assert.ok(result.history.filter((h) => h.key.startsWith("p24|")).every((h) => h.recommended === 80));
});

test("the job's total decides, not the line: a short run on a big job counts", () => {
  const rows = ["J1", "J2", "J3", "J4"].flatMap((p) => [bid(p, RCP24, 2000, 80), bid(p, RCP36, 40, 150)]);
  const row = rowOf(rows, "p36");
  assert.equal(row.priceBids, 4);
  assert.equal(row.smallJobBidsLeftOut, 0);
});

test("sizes add up, RCB included, and one bidder's blank lines do not shrink the job", () => {
  const rows = ["J1", "J2", "J3", "J4"].flatMap((p) => [
    bid(p, RCP24, 600, 80), bid(p, BOX, 400, 500),
    bid(p, RCP24, 600, 82, "Bolt"), bid(p, BOX, 400, 510, "Bolt"),
    bid(p, RCP24, 600, 84, "Core"),
  ]);
  const row = rowOf([...rows, ...small], "p24");
  assert.equal(row.priceBids, 12);
  assert.equal(row.smallJobBidsLeftOut, 5);
});

test("with fewer than 4 qualifying projects, all bids are used", () => {
  const row = rowOf([...big.slice(0, 3), ...small], "p24");
  assert.equal(row.priceBids, 8);
  assert.equal(row.smallJobBidsLeftOut, 0);
  assert.equal(row.recommendedPrice, 120);
  assert.match(row.priceBasis, /small jobs included/);
});
