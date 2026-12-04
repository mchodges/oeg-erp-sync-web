import { test } from "node:test";
import assert from "node:assert/strict";
import { blendWithCurve, concreteSqFt, curvePrice, fitBoxCurve, isTrenchlessLine, parseBoxItem, type BoxBid } from "../lib/boxCurve";
import { computeEstimateReport } from "../lib/pricingMath";
import { normalizeDescription } from "../lib/normalizeText";
import type { MasterCatalogRecord } from "../lib/airtablePricing";
import type { BidHistoryRow } from "../lib/supabase";

const name = (span: number, rise: number) => `${span}'x${rise}', CLIII R/G, RCB Storm Sewer`;

test("reads the size from catalog names and nothing else", () => {
  assert.deepEqual(parseBoxItem(name(8, 5)), { span: 8, rise: 5 });
  assert.deepEqual(parseBoxItem("8'x6' CLIII R/G, RCB Storm Sewer"), { span: 8, rise: 6 });
  assert.equal(parseBoxItem("8-Foot x 5-Foot Junction Box"), null);
  assert.equal(parseBoxItem("24-Inch, RCP Storm Sewer"), null);
});

test("concrete area reproduces the TxDOT section weights", () => {
  // Tons per 8 ft of box, as printed on SCP-5, SCP-6, SCP-7, SCP-10 and SCP-12.
  const sheets: [number, number, number][] = [
    [5, 5, 6.9],
    [6, 6, 9.6],
    [7, 6, 12.0],
    [10, 5, 17.5],
    [12, 4, 22.8],
  ];
  for (const [span, rise, tons] of sheets) {
    const computed = (concreteSqFt({ span, rise }) * 150 * 8) / 2000;
    assert.ok(Math.abs(computed - tons) < 0.06, `${span}x${rise}: ${computed.toFixed(2)} vs ${tons}`);
  }
});

test("spots trenchless and jacked boxes", () => {
  assert.equal(isTrenchlessLine("8 FT X 7 FT REINFORCED CONCRETE BOX STRM SWR FOR TRENCHLESS CONSTRUCTION"), true);
  assert.equal(isTrenchlessLine("8'x6' RCB by Hand Jacking"), true);
  assert.equal(isTrenchlessLine("8'x6' RCB by Open-Cut, Complete in Place"), false);
});

const SIZES: [number, number][] = [
  [4, 3],
  [5, 4],
  [5, 5],
  [6, 5],
  [7, 5],
  [8, 5],
  [8, 7],
  [9, 7],
  [10, 5],
  [10, 6],
];
const onLine = (span: number, rise: number) => 100 + 30 * concreteSqFt({ span, rise });
const bid = (span: number, rise: number, projectName: string, price: number): BoxBid => ({
  span,
  rise,
  price,
  projectName,
  date: "2026-09-01",
});

test("one wild job does not tilt the curve", () => {
  const bids = SIZES.map(([s, r]) => bid(s, r, `p${s}${r}`, onLine(s, r)));
  bids.push(bid(12, 4, "city job", 5000));
  const curve = fitBoxCurve(bids, "2026-12-01");
  assert.ok(curve);
  assert.ok(Math.abs(curve.perSqFt - 30) < 1e-6);
  assert.ok(Math.abs(curvePrice(curve, { span: 6, rise: 4 }) - onLine(6, 4)) < 1e-6);
});

test("too little data gives no curve", () => {
  assert.equal(fitBoxCurve([bid(5, 4, "a", 400), bid(6, 5, "a", 500)], "2026-12-01"), null);
});

test("own bids count for more with more projects", () => {
  assert.equal(blendWithCurve(600, null, 0), 600);
  assert.equal(blendWithCurve(600, 800, 1), 650);
  assert.equal(blendWithCurve(600, 800, 3), 700);
});

test("the pricing report prices box sizes from the curve", () => {
  const item = (id: string, masterItemName: string): MasterCatalogRecord => ({
    id, masterItemName, standardUnit: "LF", category: "Storm", excludeFromStats: false,
    combinesInto: "", matchNotes: "", core: false, manualOverride: null,
  });

  const catalog = [...SIZES, [6, 4], [6, 6]].map(([s, r]) => item(`${s}x${r}`, name(s, r)));
  const dictionary = new Map<string, string>();
  const history: BidHistoryRow[] = [];
  const add = (itemId: string, description: string, projectName: string, price: number) => {
    dictionary.set(normalizeDescription(description), itemId);
    history.push({
      id: history.length + 1,
      sourceFile: "f",
      projectName,
      bidDate: "09/01/2026",
      contractor: "c",
      originalDescription: description,
      qty: 100,
      unit: "LF",
      price,
    });
  };
  for (const [s, r] of SIZES) add(`${s}x${r}`, `${s} X ${r} BOX`, `job ${s}${r}`, onLine(s, r));
  // 6x6 has one project, 20% over the line; its 3-project weight pulls it most of the way back.
  add("6x6", "6 X 6 BOX", "job 66", onLine(6, 6) * 1.4);
  add("8x7", "8 X 7 BOX FOR TRENCHLESS CONSTRUCTION", "tunnel job", 2000);

  const result = computeEstimateReport(history, dictionary, catalog, new Set(), "2026-12-01");
  const row = (id: string) => result.report.find((r) => r.recordId === id)!;

  assert.ok(result.boxCurve);
  // Never bid: priced from the curve, and says so.
  assert.ok(Math.abs(row("6x4").recommendedPrice! - onLine(6, 4)) < 0.01);
  assert.match(row("6x4").priceCheck, /no bids of its own/);
  // Bid once: a quarter its own, three quarters curve, and flagged for being far from it.
  assert.ok(Math.abs(row("6x6").recommendedPrice! - onLine(6, 6) * 1.1) < 0.01);
  assert.match(row("6x6").priceCheck, /above the box curve/);
  // The trenchless line is left out.
  assert.ok(Math.abs(row("8x7").recommendedPrice! - onLine(8, 7)) < 0.01);
  assert.equal(result.scopeConflicts.length, 1);
  assert.match(row("8x7").priceCheck, /trenchless/);
  // Sizes the catalog lacks are still listed.
  assert.ok(result.boxCurve.table.some((r) => r.size === "9'x4'" && r.catalogItem === null && r.price > 0));
});
