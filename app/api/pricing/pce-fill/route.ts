import { NextRequest, NextResponse } from "next/server";
import { fillPceTemplate, readPceLines, type PceWrite } from "@/lib/pceTemplate";
import { fetchPceLines } from "@/lib/pceLines";
import type { PceFillResponse } from "@/types";

export const maxDuration = 60;

/**
 * Step 2: return a filled copy of the uploaded template. The prices are PCE_Lines.New_Price,
 * so exactly what was reviewed in Airtable goes in; the uploaded file itself is not kept.
 */
export async function POST(req: NextRequest) {
  try {
    const file = (await req.formData()).get("file");
    if (!file || typeof file === "string") {
      return NextResponse.json({ error: "Choose the PCE template file first." }, { status: 400 });
    }
    const template = new Uint8Array(await file.arrayBuffer());
    const lines = readPceLines(template);
    const records = new Map((await fetchPceLines()).map((r) => [r.key, r]));

    const missing = lines.filter((l) => !records.has(l.key));
    if (missing.length > 0 || lines.length === 0) {
      return NextResponse.json(
        { error: `${missing.length || "No"} template lines are not in the review table. Run step 1 with this file first.` },
        { status: 400 },
      );
    }

    const writes: PceWrite[] = [];
    const changed: PceFillResponse["changed"] = [];
    const leftAlone: PceFillResponse["leftAlone"] = [];
    let unchanged = 0;
    for (const line of lines) {
      const record = records.get(line.key)!;
      const entry = { tab: line.tab, description: line.description, oldPrice: line.price };
      if (line.isFormula || record.newPrice === null) {
        leftAlone.push({ ...entry, reason: line.isFormula ? "Linked formula: left alone" : record.status });
        continue;
      }
      writes.push({ tab: line.tab, row: line.row, price: record.newPrice });
      if (line.price !== null && Math.abs(line.price - record.newPrice) < 0.005) unchanged++;
      else changed.push({ ...entry, newPrice: record.newPrice, status: record.status });
    }

    const now = new Date();
    const dateText = now.toLocaleDateString("en-US", { timeZone: "America/Chicago" });
    const filled = fillPceTemplate(template, writes, dateText);
    const stamp = now.toLocaleDateString("en-CA", { timeZone: "America/Chicago" }).replace(/-/g, "");

    const result: PceFillResponse = {
      filename: `PCE Master Template (${stamp}).xlsx`,
      base64: Buffer.from(filled.data).toString("base64"),
      changed,
      unchanged,
      leftAlone,
      couldNotWrite: filled.skipped.map((w) => `${w.tab} row ${w.row}`),
      removedExtraTab: filled.removedExtraTab,
    };
    return NextResponse.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[pricing/pce-fill]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
