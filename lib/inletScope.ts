/**
 * Inlets are bid either whole or as Stage 1 and Stage 2 lines. A stage line priced as a whole inlet
 * counts half the job as all of it, and a whole line priced as a stage counts all of it as half, so
 * both are checked here in plain code, whatever the AI or a reviewer chose. Used by the pricing
 * report, the trends, the AI matcher and the review screen.
 */
import { normalizeDescription } from "./normalizeText";
import { isTrenchlessLine, parseBoxItem } from "./boxCurve";

/** What part of an inlet a bid line prices. "partial" is a split line that names no stage number. */
export type LineScope = "whole" | "stage1" | "stage2" | "partial";

const NUMBER = "(?:iii|ii|iv|i|1|2|one|two)";
const END = "(?![a-z0-9])";

/**
 * Phrases that use the word "stage" without saying which part of the inlet the line prices. Removed
 * before looking for a stage. "Inlet protection barrier for Stage I inlet" even appears inside
 * Stage II lines.
 */
const NOT_SCOPE: RegExp[] = [
  // "(includes) [Stage I] inlet protection barrier(s) [(for) Stage I (and II) inlet(s)]"
  new RegExp(
    `(?:\\bstages?\\s*[-#.]?\\s*${NUMBER}${END}\\s+)?(?:silt\\s+)?\\binlet\\s+protection(?:\\s+barriers?)?` +
      `(?:\\s*\\(?\\s*(?:for\\s+)?stages?\\s*[-#.]?\\s*${NUMBER}${END}` +
      `(?:\\s*(?:and|&)\\s*(?:stage\\s*)?${NUMBER}${END})?(?:\\s+inlets?)?\\)?)?`,
    "g",
  ),
  // "during Stage 1 of the construction": the project's phasing, not the inlet's.
  new RegExp(`\\bstage\\s*[-#.]?\\s*${NUMBER}${END}\\s+of\\s+(?:the\\s+)?construction`, "g"),
];

const BOTH_STAGES = new RegExp(`\\bstages?\\s*[-#.]?\\s*(?:i|1|one)\\s*(?:and|&|\\+)\\s*(?:stage\\s*)?(?:ii|2|two)${END}`);
const STAGE_1 = new RegExp(`\\bstage\\s*[-#.:]?\\s*(?:i|1|one)${END}|\\b(?:1st|first)\\s+stage\\b|\\blower\\s+portion\\b`);
const STAGE_2 = new RegExp(`\\bstage\\s*[-#.:]?\\s*(?:ii|2|two)${END}|\\b(?:2nd|second)\\s+stage\\b|\\bupper\\s+portion\\b`);
const PERCENT_OF_TOTAL = /%\s*of\s+(?:the\s+)?total\b/;

/** A top built "on existing Stage One inlet structure" is Stage 2 work, whatever stage it names. */
const ON_EXISTING_STAGE_1 = /\bon\s+(?:an?\s+|the\s+)?existing\s+stage\s*[-#.]?\s*(?:i|1|one)(?![a-z0-9])/;

export function lineScope(description: string): LineScope {
  let text = normalizeDescription(description).toLowerCase();
  for (const phrase of NOT_SCOPE) text = text.replace(phrase, " ");

  if (ON_EXISTING_STAGE_1.test(text)) return "stage2";
  if (BOTH_STAGES.test(text)) return "whole";
  const one = STAGE_1.test(text);
  const two = STAGE_2.test(text);
  if (one && two) return "partial";
  if (one) return "stage1";
  if (two) return "stage2";
  return PERCENT_OF_TOTAL.test(text) ? "partial" : "whole";
}

/**
 * Catalog items the check applies to: inlets and structures with an inlet top. Inlet protection
 * barriers are bid by construction stage and inlet leads are pipe, so neither is split this way.
 */
export function isInletItem(itemName: string): boolean {
  return /\binlet\b/i.test(itemName) && !/\bprotection\b|\blead\b/i.test(itemName);
}

/** 1 or 2 for a stage catalog item ("… Inlet - Stage 1"), null for a whole item. */
export function itemStage(itemName: string): 1 | 2 | null {
  const m = /\bstage\s*(1|2)\s*$/i.exec(itemName.trim());
  return m ? (Number(m[1]) as 1 | 2) : null;
}

/** Why this bid line cannot be priced under this catalog item, or null when it can. */
export function scopeConflict(description: string, itemName: string): string | null {
  // Not an inlet rule, but checked in the same places: a box item prices open-cut work only.
  if (parseBoxItem(itemName)) {
    return isTrenchlessLine(description) ? "The line is trenchless or jacked work; this item is an open-cut box." : null;
  }
  if (!isInletItem(itemName)) return null;
  const line = lineScope(description);
  const item = itemStage(itemName);

  if (item === null) {
    if (line === "whole") return null;
    const part = line === "stage1" ? "Stage 1 only" : line === "stage2" ? "Stage 2 only" : "only part";
    return `The line prices ${part} of an inlet; this item is a whole inlet.`;
  }
  if (line === "whole") return `The line does not name a stage; this item is Stage ${item} only.`;
  if (line !== "partial" && line !== `stage${item}`) {
    return `The line is Stage ${line === "stage1" ? 1 : 2}; this item is Stage ${item}.`;
  }
  return null;
}
