// The lab's digest-data RESULTS workbook (NALS_LIQUID_SOLID_DIGESTDATA_XL_20250922_REV12): the
// ICP-OES results of liquids and digested solids, one sheet per dilution, and the REPORT DATA
// sheets the report's tables are copied from.
//
// Each dilution sheet has a band of 45 sample rows (18–62): the client's sample name in A, the
// NALS id in B ("Comment"), and from C the readings, line by line, as ICP Expert's export gives
// them — the adjusted concentration (mg/kg for a solid, its weight and volume applied) to four
// decimals with its flag ("o", "u"), "Uncal" for the internal standards. Read off the lab's
// 2026NALS02963/02965/02975 workbook (Oct 9 2026):
//
//   - a solid goes on the sheet of its nominal dilution: 10X of a digest of m g in V mL is
//     V/m × 10 — 0.2 g in 15 mL reads "SOLIDS 750X";
//   - a reading over the curve ("o") is answered by the sample's least-diluted re-run that reads
//     inside it (and is filled yellow) — every line but an internal standard's; a re-run that
//     reads well under the point the sample went over the curve does not answer it (a digest
//     re-run that went wrong), and the "o" reading stays;
//   - the band closes with the "RL" row, "u" in every line.

import { EXPORT_DECIMALS, exportFlag, exportNumber } from "./raw-parsers/icpoes-esws.mjs";
import { baseSampleId, isDilution, normalizeSampleId } from "./raw-parsers/normalize.mjs";

export const DIGEST_DATA_TEMPLATE = "NALS_LIQUID_SOLID_DIGESTDATA_XL_20250922_REV12";

/** The band of every dilution sheet: rows, the first reading column (C), the last (DI). */
export const DIGEST_DATA_BAND = Object.freeze({ firstRow: 18, lastRow: 62, firstColumn: 3, lastColumn: 113, lineRow: 16 });

/** The dilution sheets, liquids by the dilution run, solids by the digest's nominal dilution. */
export const DIGEST_DATA_SHEETS = Object.freeze([
  Object.freeze({ name: "LIQUIDS NO DILUTION", material: "water", factor: 1 }),
  Object.freeze({ name: "LIQUIDS 10X", material: "water", factor: 10 }),
  Object.freeze({ name: "LIQUIDS 100X", material: "water", factor: 100 }),
  Object.freeze({ name: "LIQUIDS 1000X", material: "water", factor: 1000 }),
  Object.freeze({ name: "SOLIDS 40X", material: "solid", factor: 40 }),
  Object.freeze({ name: "SOLIDS 750X", material: "solid", factor: 750 }),
  Object.freeze({ name: "SOLIDS 1000X", material: "solid", factor: 1000 }),
  Object.freeze({ name: "SOLIDS 1500X", material: "solid", factor: 1500 }),
]);

/** A digested solid: a weight and volume entered (not 1 / 1). */
function isSolid(run) {
  return Number(run.weight) > 0 && Number(run.volume) > 0 && !(run.weight === 1 && run.volume === 1);
}

/** The dilution sheet a run's readings go on. */
export function digestDataSheetFor(run) {
  const solid = isSolid(run);
  const dilution = Number(run.dilution) > 0 ? Number(run.dilution) : 1;
  const factor = solid ? dilution * (run.volume / run.weight) : dilution;
  const choices = DIGEST_DATA_SHEETS.filter((s) => s.material === (solid ? "solid" : "water"));
  return choices.reduce((best, s) => (Math.abs(Math.log(s.factor / factor)) < Math.abs(Math.log(best.factor / factor)) ? s : best)).name;
}

/** A reading as the instrument's export gives it. */
function exported(m) {
  if (!m) return null;
  if (m.uncal) return "Uncal";
  if (typeof m.adjusted !== "number") return null;
  const value = exportNumber(m.adjusted);
  const flag = exportFlag(m);
  return flag ? `${value.toFixed(EXPORT_DECIMALS)} ${flag}` : value;
}

/** The re-runs of a solution at a dilution, least diluted first. */
function dilutionsOf(runs, index) {
  const base = normalizeSampleId(baseSampleId(runs[index].label));
  return runs
    .map((run, i) => ({ run, i }))
    .filter(({ run, i }) => i !== index && isDilution(run.label) && normalizeSampleId(baseSampleId(run.label)) === base)
    .sort((a, b) => (a.run.dilutionFactor || a.run.dilution || 1) - (b.run.dilutionFactor || b.run.dilution || 1))
    .map(({ i }) => i);
}

/**
 * Whether a re-run's reading answers an over-range one: inside its curve, and not well under the
 * point the sample went over (the top standard, in the sample's units).
 */
function answers(over, answer, calMax) {
  if (!answer || answer.uncal || answer.over || typeof answer.adjusted !== "number") return false;
  if (!(calMax > 0) || !(over.unadjusted > 0)) return true;
  const overPoint = calMax * (over.adjusted / over.unadjusted);
  return answer.adjusted >= 0.9 * overPoint;
}

/**
 * The band of each dilution sheet for the chosen samples, in the order given.
 *
 * @param {{ runs: Array, analytes: Array<{ key, rawLabel, calMax }> }} extract the .esws, read
 * @param {Array<{ run: number, name?: string, id?: string }>} samples run index, the client's
 *   name (column A; the id when absent) and the id (column B; the run's label when absent)
 * @param {{ rlRow?: boolean }} [options] close each sheet's band with the "RL" row (default on)
 * @returns {Array<{ sheet: string, rows: Array<{ name, id, values: Record<string, number|string|null>, answered: Record<string, string> }>, overflow: string[] }>}
 *   overflow: the ids past the sheet's 44 sample rows, left out
 *   values and answered by line label ("Al 396.152 nm"); answered names the re-run a reading came from
 */
export function digestDataBand(extract, samples, { rlRow = true } = {}) {
  const { runs, analytes } = extract;
  const bySheet = new Map();
  for (const sample of samples) {
    const run = runs[sample.run];
    if (!run) continue;
    const sheet = digestDataSheetFor(run);
    const values = {};
    const answered = {};
    const reruns = dilutionsOf(runs, sample.run);
    // An internal-standard element (a line of it reads "Uncal": Y, Sc, Bi, Li) is not answered
    // from the dilution — its other lines keep their "o".
    const element = (a) => String(a.rawLabel).split(/[\s-]/)[0];
    const internal = new Set(analytes.filter((a) => run.measurements?.[a.key]?.uncal).map(element));
    for (const a of analytes) {
      const m = run.measurements?.[a.key];
      let reading = exported(m);
      if (m?.over && !internal.has(element(a))) {
        const answer = reruns.find((i) => answers(m, runs[i].measurements?.[a.key], a.calMax));
        if (answer != null) {
          reading = exported(runs[answer].measurements[a.key]);
          answered[a.rawLabel] = runs[answer].label;
        }
      }
      values[a.rawLabel] = reading;
    }
    if (!bySheet.has(sheet)) bySheet.set(sheet, []);
    bySheet.get(sheet).push({ name: sample.name ?? sample.id ?? run.label, id: sample.id ?? run.label, values, answered });
  }
  // A sheet holds 45 rows (44 samples and the RL row): the rest are named, not dropped unsaid.
  const room = DIGEST_DATA_BAND.lastRow - DIGEST_DATA_BAND.firstRow + (rlRow ? 0 : 1);
  return DIGEST_DATA_SHEETS.filter((s) => bySheet.has(s.name)).map((s) => {
    const all = bySheet.get(s.name);
    const rows = all.slice(0, room);
    if (rlRow) rows.push({ name: "RL", id: "RL", values: Object.fromEntries(analytes.map((a) => [a.rawLabel, "u"])), answered: {} });
    return { sheet: s.name, rows, overflow: all.slice(room).map((row) => row.id) };
  });
}

const columnName = (n) => {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
};

/**
 * The cells to write into the blank template for a band: each sheet's rows (A name, B id, the
 * readings under their line's column) and the header on LIQUIDS NO DILUTION.
 *
 * @param {ReturnType<typeof digestDataBand>} band
 * @param {string[]} lines the template's line labels, column C onwards (its row 16)
 * @param {{ analyst?, date?: Date|null, clientName?, supervisor?, company?, referenceFile?, sampleCount? }} [header]
 * @returns {Record<string, Array<{ ref: string, value: unknown }>>}
 */
export function digestDataEdits(band, lines, header = {}) {
  const edits = {};
  const column = new Map(lines.map((line, j) => [String(line).toLowerCase(), columnName(DIGEST_DATA_BAND.firstColumn + j)]));
  for (const { sheet, rows } of band) {
    const cells = [];
    rows.forEach((row, k) => {
      const r = DIGEST_DATA_BAND.firstRow + k;
      cells.push({ ref: `A${r}`, value: row.name }, { ref: `B${r}`, value: row.id });
      for (const [line, value] of Object.entries(row.values)) {
        const col = column.get(line.toLowerCase());
        if (col && value != null) cells.push({ ref: `${col}${r}`, value });
      }
    });
    edits[sheet] = cells;
  }
  const head = [
    ["B5", header.analyst],
    ["B8", header.date instanceof Date ? excelSerial(header.date) : header.date],
    ["B9", header.clientName],
    ["B10", header.supervisor],
    ["B11", header.company],
    ["B12", header.referenceFile],
    ["B13", header.sampleCount],
  ].filter(([, v]) => v != null && v !== "");
  if (head.length) edits["LIQUIDS NO DILUTION"] = [...(edits["LIQUIDS NO DILUTION"] ?? []), ...head.map(([ref, value]) => ({ ref, value }))];
  return edits;
}

function excelSerial(date) {
  return Number.isNaN(date.getTime()) ? null : (date.getTime() - Date.UTC(1899, 11, 30)) / 86400000;
}
