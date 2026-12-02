/** The PCE_Lines table in Airtable: where the template's lines are reviewed before they are filled in. */
import { createRecords, fetchAllRecords, normalizeLinkedIds, updateRecords } from "./airtable";
import { catalogNameToId, fetchMasterCatalog, PRICING_BASE_ID } from "./airtablePricing";
import { normalizePceText, type PceTemplateLine } from "./pceTemplate";

const PCE_LINES_TABLE = () => process.env.PCE_LINES_TABLE_ID ?? "tblOmWn0zMebrer5j";

/**
 * Template wording that differs from the catalog item's name. Only used to pick the item when a
 * line is first added; after that the Item link in Airtable is what counts.
 */
const NAME_ALIASES: Record<string, string> = {
  "8-Inch C-900, PVC Bore and Jack w/ Case Pipe": "8-Inch PVC Bore and Jack with Case Pipe",
  "8-Inch Bore and Jack": "8-Inch Bore and Jack with Casing (Carrier Pipe Excluded)",
  "10-Inch Bore and Jack": "10-Inch Bore and Jack with Casing (Carrier Pipe Excluded)",
  "12-Inch Bore and Jack": "12-Inch Bore and Jack with Casing (Carrier Pipe Excluded)",
  "16-Inch Bore and Jack": "16-Inch Bore and Jack with Casing (Carrier Pipe Excluded)",
  "Detention Basin Excavation On-Site Disposal": "Basin Excavation On-Site, All-In (Haul, Place, Compact)",
  "Amenity Lake Excavation": "Basin Excavation On-Site, All-In (Haul, Place, Compact)",
};

export interface PceLineRecord {
  id: string;
  key: string;
  itemId: string;
  currentPrice: number | null;
  /** What to write into the template; null means leave the template's price alone. */
  newPrice: number | null;
  status: string;
}

export async function fetchPceLines(): Promise<PceLineRecord[]> {
  const records = await fetchAllRecords(
    PCE_LINES_TABLE(),
    { fields: ["Key", "Item", "Current_Price", "New_Price", "Status"] },
    PRICING_BASE_ID(),
  );
  return records.map((r) => ({
    id: r.id,
    key: String(r.fields.Key ?? ""),
    itemId: normalizeLinkedIds(r.fields.Item)[0] ?? "",
    currentPrice: typeof r.fields.Current_Price === "number" ? r.fields.Current_Price : null,
    newPrice: typeof r.fields.New_Price === "number" ? r.fields.New_Price : null,
    status: String(r.fields.Status ?? ""),
  }));
}

export interface PceSyncCounts {
  lines: number;
  added: number;
  updated: number;
  /** Lines with no catalog item linked yet. */
  unmatched: string[];
  /** Rows in Airtable whose line is no longer in the uploaded template. */
  notInTemplate: number;
}

/**
 * Makes PCE_Lines mirror the uploaded template. New lines are added in template order with a
 * catalog item picked by name. Existing lines only get their template facts refreshed: Item,
 * Override_Price and Keep_Current are the reviewer's and are never touched.
 */
export async function syncPceLines(lines: PceTemplateLine[]): Promise<PceSyncCounts> {
  const [existing, catalog] = await Promise.all([fetchPceLines(), fetchMasterCatalog()]);
  const byKey = new Map(existing.map((r) => [r.key, r]));
  const idByName = catalogNameToId(catalog);
  const idByText = new Map([...idByName].map(([name, id]) => [normalizePceText(name), id]));
  const aliases = new Map(
    Object.entries(NAME_ALIASES).map(([from, to]) => [normalizePceText(from), normalizePceText(to)]),
  );
  const itemFor = (description: string) => {
    const text = normalizePceText(description);
    return idByText.get(text) ?? idByText.get(aliases.get(text) ?? "") ?? "";
  };

  const facts = (l: PceTemplateLine) => ({
    Line: l.description,
    Tab: l.tab,
    Unit: l.unit,
    Current_Price: l.price,
    Row: l.row,
    Order: l.order,
    Template_Formula: l.isFormula,
    Key: l.key,
  });

  const creates: { fields: Record<string, unknown> }[] = [];
  const updates: { id: string; fields: Record<string, unknown> }[] = [];
  const unmatched: string[] = [];
  for (const line of lines) {
    const record = byKey.get(line.key);
    const itemId = record ? record.itemId : itemFor(line.description);
    if (!itemId && !line.isFormula) unmatched.push(`${line.tab}: ${line.description}`);
    if (record) updates.push({ id: record.id, fields: facts(line) });
    else creates.push({ fields: { ...facts(line), ...(itemId ? { Item: [itemId] } : {}) } });
  }

  await createRecords(PCE_LINES_TABLE(), creates, PRICING_BASE_ID());
  await updateRecords(PCE_LINES_TABLE(), updates, PRICING_BASE_ID());

  const keys = new Set(lines.map((l) => l.key));
  return {
    lines: lines.length,
    added: creates.length,
    updated: updates.length,
    unmatched,
    notInTemplate: existing.filter((r) => !keys.has(r.key)).length,
  };
}
