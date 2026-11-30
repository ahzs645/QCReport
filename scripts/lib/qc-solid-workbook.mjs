// The lab's solids QC workbook (NALS_SOLIDICPOES_QC_XL_20250725_Rev1) filled for one planned batch.
//
// Starts from the blank template (templates/nals-solid-qc-template.xlsx, derived from a lab copy
// by scripts/build-solid-qc-template.mjs) and sets VALUES only — the header, the spike set-up
// (B17–B21), the band's solution names and readings (B26:DI37) and the SUMMARY TABLE's comments
// (P64:P116). Every formula, the CODES tables, the slicer and the styling stay the lab's own, and
// the workbook is flagged to recalculate when Excel opens it, so its numbers are Excel's.
//
// Browser-safe: bytes in, bytes out.

import { applyEdits, loadXlsxZip } from "./xlsx-zip.mjs";
import { PLAN_ROLES } from "./qc-plan.mjs";
import { WATER_REPORTABLE_LIMITS } from "./data/qc-workbook-reference.mjs";

/** The band's top row (BATCH row 26 holds the IPC blank). */
const BAND_TOP = 26;
/** Column C holds the first of the 111 lines, in the CODES table's order. */
const FIRST_COLUMN = 3;
const LINES = WATER_REPORTABLE_LIMITS.map(([line]) => line);

function column(n) {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** A day as Excel's serial number (the header's date cell is formatted as a date). */
export function excelSerial(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return (day - Date.UTC(1899, 11, 30)) / 86400000;
}

/**
 * The cell edits for one batch.
 * @param {object} batch a planQcRun() batch of material "solid" (its band, solid set-up, table)
 * @param {object} [header] { analyst, director, date, clientName, supervisor, clientCompany, referenceFile, sampleCount }
 * @returns {{ BATCH: Array<{ref,value}>, "SUMMARY TABLE": Array<{ref,value}> }}
 */
export function solidQcEdits(batch, header = {}) {
  const batchCells = [];
  const set = (ref, value) => batchCells.push({ ref, value: value === undefined ? null : value });
  set("B4", batch.letter || "A");
  if (header.analyst !== undefined) set("B6", header.analyst || null);
  if (header.director) set("B7", header.director);
  set("B9", header.date ? excelSerial(header.date) : null);
  set("B10", header.clientName || null);
  set("B11", header.supervisor || null);
  set("B12", header.clientCompany || null);
  set("B13", header.referenceFile || null);
  set("B14", header.sampleCount ?? (batch.sampleLabels?.length || null));
  const solid = batch.solid ?? {};
  if (solid.tubeVolume != null) set("B17", solid.tubeVolume);
  if (solid.stock != null) set("B18", solid.stock);
  if (solid.stockHg != null) set("B19", solid.stockHg);
  if (solid.spikeVolume != null) set("B20", solid.spikeVolume);
  set("B21", solid.sampleAmount ?? null);

  PLAN_ROLES.forEach((role, i) => {
    const r = BAND_TOP + i;
    const row = batch.band?.[role];
    set(`B${r}`, row?.label ?? null);
    LINES.forEach((line, j) => set(`${column(FIRST_COLUMN + j)}${r}`, row ? row.values?.[line] ?? null : null));
  });

  const summaryCells = (batch.table?.rows ?? []).map((row, i) => ({ ref: `P${64 + i}`, value: row.comment || null }));
  return { BATCH: batchCells, "SUMMARY TABLE": summaryCells };
}

/**
 * Fill the blank solids QC template for one batch.
 * @param {ArrayBuffer|Uint8Array} templateBytes templates/nals-solid-qc-template.xlsx
 * @returns {Promise<Uint8Array>}
 */
export async function fillSolidQcWorkbook(templateBytes, batch, header = {}) {
  const zip = await loadXlsxZip(templateBytes);
  await applyEdits(zip, { setCells: solidQcEdits(batch, header), fullCalcOnLoad: true });
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}
