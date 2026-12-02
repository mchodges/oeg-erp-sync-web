/**
 * Reads the priced lines of the PCE master template and writes new unit prices back into it.
 * Writing edits the workbook's own XML in place rather than re-saving it through a spreadsheet
 * library, so styling, print setup, formulas and everything else stay exactly as they were.
 */
import * as XLSX from "xlsx";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

/** The tabs that hold priced lines, in template order (also the choices of PCE_Lines.Tab). */
export const PCE_TABS = [
  "Clearing",
  "Water",
  "Wastewater",
  "Storm Water",
  "Detention",
  "Amenity",
  "Paving",
  "LID Landscape",
  "Misc.",
];
/** A stray copy of Misc. in the April 2026 template; ignored when reading and removed when filling. */
const REMOVED_SHEET = "Misc. (2)";
const FIRST_LINE_ROW = 10;
/** The "prior price" and "% change" columns (outside the print area), cleared from this row down. */
const CLEARED_COLUMNS = ["G", "H"];
const CLEARED_FROM_ROW = 9;

export interface PceTemplateLine {
  /** Tab + description, stable when rows are inserted or moved. */
  key: string;
  tab: string;
  row: number;
  /** Position across the whole workbook, for sorting. */
  order: number;
  description: string;
  unit: string;
  /** Unit price now in the template, or null when blank. */
  price: number | null;
  /** The template calculates this price with a formula. */
  isFormula: boolean;
}

export function normalizePceText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function normalizePceUnit(u: string): string {
  const s = u.trim().toUpperCase().replace(/\.$/, "");
  if (s === "TONS") return "TON";
  if (s === "DAYS") return "DAY";
  return s;
}

/** Every row from row 10 down with a description in column B and a unit in column D. */
export function readPceLines(data: Uint8Array): PceTemplateLine[] {
  const wb = XLSX.read(data, { type: "array", cellFormula: true });
  const lines: PceTemplateLine[] = [];
  const seen = new Map<string, number>();
  PCE_TABS.forEach((tab, tabIndex) => {
    const ws = wb.Sheets[tab];
    if (!ws?.["!ref"]) return;
    const lastRow = XLSX.utils.decode_range(ws["!ref"]).e.r + 1;
    for (let row = FIRST_LINE_ROW; row <= lastRow; row++) {
      const description = String(ws[`B${row}`]?.v ?? "").trim();
      const unit = String(ws[`D${row}`]?.v ?? "").trim();
      if (!description || !unit) continue;
      const cell = ws[`E${row}`];
      const base = `${tab}|${normalizePceText(description)}`;
      const copy = (seen.get(base) ?? 0) + 1;
      seen.set(base, copy);
      lines.push({
        key: copy === 1 ? base : `${base}#${copy}`,
        tab,
        row,
        order: (tabIndex + 1) * 1000 + row,
        description,
        unit: normalizePceUnit(unit),
        price: typeof cell?.v === "number" ? cell.v : null,
        isFormula: Boolean(cell?.f),
      });
    }
  });
  return lines;
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** Matches one cell element, self-closing or not: [1] its other attributes, [2] its contents. */
function cellPattern(ref: string): RegExp {
  return new RegExp(`<c r="${ref}"((?:\\s+[\\w:]+="[^"]*")*)\\s*(?:/>|>([\\s\\S]*?)</c>)`);
}

/** The cell's attributes without its value type, so the style survives a change of contents. */
function styleOnly(attributes: string): string {
  return attributes.replace(/\s+t="[^"]*"/, "");
}

/** Sheet name -> path of its XML inside the package, plus the relationship id. */
function sheetPaths(workbook: string, rels: string): Map<string, { path: string; relId: string }> {
  const targets = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\s[^>]*?\/>/g)) {
    const id = /\sId="([^"]+)"/.exec(m[0])?.[1];
    const target = /\sTarget="([^"]+)"/.exec(m[0])?.[1];
    if (id && target) targets.set(id, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  }
  const out = new Map<string, { path: string; relId: string }>();
  for (const m of workbook.matchAll(/<sheet\s[^>]*?\/>/g)) {
    const name = /\sname="([^"]+)"/.exec(m[0])?.[1];
    const relId = /\sr:id="([^"]+)"/.exec(m[0])?.[1];
    const path = relId ? targets.get(relId) : undefined;
    if (name && relId && path) out.set(unescapeXml(name), { path, relId });
  }
  return out;
}

export interface PceWrite {
  tab: string;
  row: number;
  price: number;
}

export interface PceFillResult {
  data: Uint8Array;
  /** Writes that could not be made: the cell is missing or holds a formula. */
  skipped: PceWrite[];
  removedExtraTab: boolean;
}

/**
 * Returns a copy of the template with the given unit prices in column E, the prior-price and
 * % change columns cleared, the "PRICING UPDATED ON" date set to `dateText`, and the stray
 * "Misc. (2)" tab removed. Formula cells are never overwritten.
 */
export function fillPceTemplate(template: Uint8Array, writes: PceWrite[], dateText: string): PceFillResult {
  const files = unzipSync(template);
  const read = (path: string) => strFromU8(files[path]);
  const write = (path: string, xml: string) => {
    files[path] = strToU8(xml);
  };

  let workbook = read("xl/workbook.xml");
  let workbookRels = read("xl/_rels/workbook.xml.rels");
  let contentTypes = read("[Content_Types].xml");
  const sheets = sheetPaths(workbook, workbookRels);
  const skipped: PceWrite[] = [];

  for (const tab of PCE_TABS) {
    const sheet = sheets.get(tab);
    if (!sheet) {
      skipped.push(...writes.filter((w) => w.tab === tab));
      continue;
    }
    let xml = read(sheet.path);

    for (const w of writes.filter((x) => x.tab === tab)) {
      const ref = `E${w.row}`;
      const match = cellPattern(ref).exec(xml);
      if (!match || match[2]?.includes("<f")) {
        skipped.push(w);
        continue;
      }
      xml = xml.replace(match[0], () => `<c r="${ref}"${styleOnly(match[1])}><v>${w.price}</v></c>`);
    }

    // Empty the old-price and % change columns; the history lives in Airtable now.
    xml = xml.replace(
      /<c r="([A-Z]+)(\d+)"((?:\s+[\w:]+="[^"]*")*)\s*(?:\/>|>[\s\S]*?<\/c>)/g,
      (whole, column: string, row: string, attributes: string) =>
        CLEARED_COLUMNS.includes(column) && Number(row) >= CLEARED_FROM_ROW
          ? `<c r="${column}${row}"${styleOnly(attributes)}/>`
          : whole,
    );
    write(sheet.path, xml);
  }

  // A price cell holding only spaces turns the line amount and the totals into #VALUE!.
  const sharedStrings = files["xl/sharedStrings.xml"] ? read("xl/sharedStrings.xml") : "";
  const strings = [...sharedStrings.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((t) => unescapeXml(t[1])).join(""),
  );
  for (const tab of PCE_TABS) {
    const sheet = sheets.get(tab);
    if (!sheet) continue;
    const xml = read(sheet.path).replace(
      /<c r="(E\d+)"((?:\s+[\w:]+="[^"]*")*)\s*>\s*<v>(\d+)<\/v>\s*<\/c>/g,
      (whole, ref: string, attributes: string, index: string) =>
        /\st="s"/.test(attributes) && strings[Number(index)]?.trim() === ""
          ? `<c r="${ref}"${styleOnly(attributes)}/>`
          : whole,
    );
    write(sheet.path, xml);
  }

  const summary = sheets.get("Summary");
  if (summary) {
    const xml = read(summary.path);
    const match = cellPattern("A4").exec(xml);
    if (match) {
      const text = escapeXml(`PRICING UPDATED ON ${dateText}`);
      write(
        summary.path,
        xml.replace(match[0], () => `<c r="A4"${styleOnly(match[1])} t="inlineStr"><is><t>${text}</t></is></c>`),
      );
    }
  }

  // Remove the stray tab: its sheet entry, files, print settings names and relationships.
  const extra = sheets.get(REMOVED_SHEET);
  if (extra) {
    const entries = [...workbook.matchAll(/<sheet\s[^>]*?\/>/g)].map((m) => m[0]);
    const index = entries.findIndex((e) => e.includes(`r:id="${extra.relId}"`));
    workbook = workbook.replace(entries[index], "");
    // Names scoped to a sheet refer to it by position, so later positions move up by one.
    workbook = workbook.replace(
      /<definedName\s[^>]*?localSheetId="(\d+)"[^>]*?>[\s\S]*?<\/definedName>/g,
      (whole, id: string) => {
        const n = Number(id);
        if (n === index) return "";
        return n > index ? whole.replace(`localSheetId="${id}"`, `localSheetId="${n - 1}"`) : whole;
      },
    );
    workbookRels = workbookRels.replace(new RegExp(`<Relationship\\s[^>]*?Id="${extra.relId}"[^>]*?/>`), "");
    contentTypes = contentTypes.replace(new RegExp(`<Override\\s[^>]*?PartName="/${extra.path}"[^>]*?/>`), "");
    delete files[extra.path];
    delete files[extra.path.replace(/worksheets\/([^/]+)$/, "worksheets/_rels/$1.rels")];
  }

  // The calculation chain lists formula cells that may no longer exist; Excel rebuilds it.
  delete files["xl/calcChain.xml"];
  workbookRels = workbookRels.replace(/<Relationship\s[^>]*?Target="calcChain\.xml"[^>]*?\/>/, "");
  contentTypes = contentTypes.replace(/<Override\s[^>]*?PartName="\/xl\/calcChain\.xml"[^>]*?\/>/, "");
  // Stored results are stale after new prices, so have Excel recalculate when the file opens.
  workbook = workbook.replace(/<calcPr(?![^>]*fullCalcOnLoad)/, '<calcPr fullCalcOnLoad="1"');

  write("xl/workbook.xml", workbook);
  write("xl/_rels/workbook.xml.rels", workbookRels);
  write("[Content_Types].xml", contentTypes);

  return { data: zipSync(files, { level: 6 }), skipped, removedExtraTab: Boolean(extra) };
}
