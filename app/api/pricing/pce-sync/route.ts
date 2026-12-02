import { NextRequest, NextResponse } from "next/server";
import { readPceLines } from "@/lib/pceTemplate";
import { syncPceLines } from "@/lib/pceLines";

export const maxDuration = 60;

/** Step 1: read the uploaded PCE template and bring the PCE_Lines review table up to date. */
export async function POST(req: NextRequest) {
  try {
    const file = (await req.formData()).get("file");
    if (!file || typeof file === "string") {
      return NextResponse.json({ error: "Choose the PCE template file first." }, { status: 400 });
    }
    const lines = readPceLines(new Uint8Array(await file.arrayBuffer()));
    if (lines.length === 0) {
      return NextResponse.json({ error: "No priced lines found. Is this the PCE master template?" }, { status: 400 });
    }
    return NextResponse.json(await syncPceLines(lines));
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[pricing/pce-sync]", message);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
