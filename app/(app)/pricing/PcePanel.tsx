"use client";

import { useState } from "react";
import type { PceFillResponse, PceSyncResponse } from "@/types";
import { Card, Spinner, ErrorCard } from "./ui";

const REVIEW_URL = "https://airtable.com/app82rCrgFJE4rhmc/tblOmWn0zMebrer5j";
const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const BUTTON =
  "px-5 py-2.5 text-sm font-semibold rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed";

async function postFile<T>(url: string, file: File): Promise<T> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch(url, { method: "POST", body: form });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `Server error ${res.status}`);
  return data as T;
}

function download(result: PceFillResponse) {
  const bytes = Uint8Array.from(atob(result.base64), (c) => c.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: XLSX_TYPE }));
  const a = document.createElement("a");
  a.href = url;
  a.download = result.filename;
  a.click();
  URL.revokeObjectURL(url);
}

function money(n: number | null): string {
  return n == null ? "blank" : n.toLocaleString(undefined, { style: "currency", currency: "USD" });
}

export function PcePanel() {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState<"" | "sync" | "fill">("");
  const [synced, setSynced] = useState<PceSyncResponse | null>(null);
  const [filled, setFilled] = useState<PceFillResponse | null>(null);
  const [error, setError] = useState("");

  const run = async (step: "sync" | "fill") => {
    if (!file) return;
    setBusy(step);
    setError("");
    try {
      if (step === "sync") {
        setFilled(null);
        setSynced(await postFile<PceSyncResponse>("/api/pricing/pce-sync", file));
      } else {
        const result = await postFile<PceFillResponse>("/api/pricing/pce-fill", file);
        setFilled(result);
        download(result);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy("");
    }
  };

  const choose = (next: File | null) => {
    setFile(next);
    setSynced(null);
    setFilled(null);
    setError("");
  };

  return (
    <div className="space-y-4">
      <Card className="px-6 py-5 space-y-3">
        <h2 className="text-base font-semibold text-gray-900">Update the PCE template</h2>
        <p className="text-sm text-gray-600">
          Run Estimate and Write to Airtable first, so the catalog prices are current. Then choose the PCE master
          template.
        </p>
        <input
          type="file"
          accept=".xlsx"
          onChange={(e) => choose(e.target.files?.[0] ?? null)}
          className="block text-sm text-gray-600 file:mr-3 file:rounded-lg file:border file:border-gray-300
            file:bg-white file:px-4 file:py-2 file:text-sm file:font-medium hover:file:bg-gray-50"
        />
      </Card>

      <Card className="px-6 py-5 space-y-3">
        <h3 className="text-sm font-semibold text-gray-800">1. Send the template&apos;s lines to Airtable</h3>
        <button
          onClick={() => run("sync")}
          disabled={!file || busy !== ""}
          className={`${BUTTON} bg-indigo-600 text-white hover:bg-indigo-700`}
        >
          Update review list
        </button>
        {synced && (
          <div className="text-sm text-gray-600 space-y-1">
            <p>
              {synced.lines} lines: {synced.added} added, {synced.updated} refreshed.
              {synced.notInTemplate > 0 && ` ${synced.notInTemplate} rows in Airtable are no longer in the template.`}
            </p>
            {synced.unmatched.length > 0 && (
              <details className="text-amber-800">
                <summary className="cursor-pointer">
                  {synced.unmatched.length} lines have no catalog item yet (pick one in the Item column, or leave them)
                </summary>
                <ul className="mt-1 text-xs space-y-0.5">
                  {synced.unmatched.map((u, i) => (
                    <li key={i}>{u}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </Card>

      <Card className="px-6 py-5 space-y-2">
        <h3 className="text-sm font-semibold text-gray-800">2. Review in Airtable</h3>
        <p className="text-sm text-gray-600">
          Compare Current_Price with New_Price. Type an Override_Price or tick Keep_Current where you want something
          else. <b>Lines marked CHECK are still written</b> unless you do one of those.
        </p>
        <a href={REVIEW_URL} target="_blank" rel="noreferrer" className="text-sm font-medium text-indigo-600 hover:underline">
          Open PCE_Lines in Airtable &rarr;
        </a>
      </Card>

      <Card className="px-6 py-5 space-y-3">
        <h3 className="text-sm font-semibold text-gray-800">3. Download the filled template</h3>
        <button
          onClick={() => run("fill")}
          disabled={!file || busy !== ""}
          className={`${BUTTON} bg-indigo-600 text-white hover:bg-indigo-700`}
        >
          Fill and download
        </button>
        {filled && (
          <div className="text-sm text-gray-600 space-y-2">
            <p>
              {filled.changed.length} prices changed, {filled.unchanged} already matched, {filled.leftAlone.length} left
              alone. Saved as {filled.filename}.
              {filled.removedExtraTab && " The extra Misc. (2) tab was removed."}
            </p>
            <button onClick={() => download(filled)} className="text-indigo-600 font-medium hover:underline">
              Download again
            </button>
            {filled.couldNotWrite.length > 0 && (
              <p className="text-amber-800">Could not write: {filled.couldNotWrite.join(", ")}.</p>
            )}
            <details>
              <summary className="cursor-pointer">What changed</summary>
              <ul className="mt-1 text-xs space-y-0.5">
                {filled.changed.map((c, i) => (
                  <li key={i}>
                    {c.tab}: {c.description} — {money(c.oldPrice)} to {money(c.newPrice)}
                    {c.status.startsWith("CHECK") && <span className="text-amber-700"> ({c.status})</span>}
                  </li>
                ))}
              </ul>
            </details>
            <details>
              <summary className="cursor-pointer">What was left alone, and why</summary>
              <ul className="mt-1 text-xs space-y-0.5">
                {filled.leftAlone.map((c, i) => (
                  <li key={i}>
                    {c.tab}: {c.description} — {money(c.oldPrice)} ({c.reason})
                  </li>
                ))}
              </ul>
            </details>
          </div>
        )}
      </Card>

      {busy && (
        <Card className="px-8 py-8 flex flex-col items-center gap-3">
          <Spinner />
          <p className="text-gray-600 text-sm">{busy === "sync" ? "Updating the review list…" : "Filling the template…"}</p>
        </Card>
      )}
      {error && <ErrorCard error={error} onRetry={() => setError("")} />}
    </div>
  );
}
