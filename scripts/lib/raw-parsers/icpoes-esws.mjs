// Parser for the raw Agilent ICP Expert worksheet export (.esws) — the native
// instrument file the analyst would otherwise have to "Export to Excel" to get
// the "Conc" / "Raw Data" sheet handled by icpoes-conc.mjs. Reading the .esws
// directly removes that manual export step.
//
// Container: a ZIP (Open Packaging Convention) whose parts are .NET
// BinaryFormatter ([MS-NRBF]) serialized object graphs — NOT text/XML. See
// nrbf.mjs for the reader and docs/esws-format.md for the format map.
//
// We use three groups of parts:
//   Method/NewElementWavelengths            → the analyte columns:
//        NewElementWavelengthDataType { Id, ElementSymbol, Wavelength.value,
//        ConcentrationUnit, CalibrationRange.Maximum }
//   Method/*SolutionDefinitions             → the run sequence, keyed by GUID:
//        SolutionDefinitionDataType { Key, Name, Dilution, Rack, Tube }
//   ResultsNew/WithoutRecalc/Solutions/*    → one part per measured solution:
//        NewSolutionData { SolutionDefinitionKey, Measurements[] }
//        NewMeasurementDataType { ElementWavelengthId, ConcentrationCalculator.average }
//
// Joins: Solution.SolutionDefinitionKey → definition.Name (the Solution Label),
// Measurement.ElementWavelengthId → analyte.Id.
//
// Verified against the sibling .xlsx export (free ground truth — every .esws is
// saved next to its .xlsx): ConcentrationCalculator.average == the "Raw Data"
// (adjusted) value to full precision (5150/5150 cells); unadjusted == adjusted /
// Dilution; the over-range "o" flag == (unadjusted > CalibrationRange.Maximum)
// (61/61 cells). The output matches icpoes-conc.mjs so this can later feed the
// same ingest path as an alternative ICPOES source.

import JSZip from "jszip";
import { numberToCol } from "../sheet-utils.mjs";
import { parseNrbf } from "./nrbf.mjs";
import { dilutionFactor, isDilution, normalizeAnalyteLabel } from "./normalize.mjs";

export const analyteKey = normalizeAnalyteLabel;

const SOLUTION_DIR = "ResultsNew/WithoutRecalc/Solutions/";
const ELEMENT_WAVELENGTHS = "Method/NewElementWavelengths";
// All solution-definition parts share the SolutionDefinitionDataType shape.
const DEFINITION_PARTS = [
  "Method/SampleSolutionDefinitions",
  "Method/StandardSolutionDefinitions",
  "Method/QCSolutionDefinitions",
  "Method/IECStandardSolutionDefinitions",
];

const endsWith = (obj, suffix) => obj && obj.__class && obj.__class.endsWith(suffix);
const member = (obj, name) => (obj && obj.members ? obj.members[name] : undefined);
/** Wavelength labels carry 3 decimals in the export ("Ag 328.068 nm"). */
const fmtWavelength = (n) => Number(n).toFixed(3);

/** Read a ZIP part as a parsed NRBF object graph, or null if the part is absent. */
export async function readPart(zip, name) {
  const file = zip.file(name);
  if (!file) return null;
  return parseNrbf(await file.async("uint8array"));
}

/**
 * ICP Expert's packed CalibrationFitType: the fit in the high word, its switches in the low.
 * Read off runs whose Calibration Fit table was seen in ICP Expert: 0x10003 is "Linear" with
 * Weighted Fit and Through Blank ticked. 0x20003 (sodium, potassium, silicon, tellurium on the
 * NALS method) is the other curved fit the method uses — a rational curve follows its standards
 * best. The two low bits are taken as weighted (1) and through blank (2), both ticked on every
 * line seen so far.
 */
export const CALIBRATION_FITS = Object.freeze({ 1: "linear", 2: "rational", 3: "quadratic" });

export function decodeCalibrationFit(code) {
  if (typeof code !== "number" || !Number.isFinite(code) || code <= 0) return null;
  const type = Math.floor(code / 65536);
  const flags = code % 65536;
  return { code, type: CALIBRATION_FITS[type] ?? `type ${type}`, weighted: Boolean(flags & 1), throughBlank: Boolean(flags & 2) };
}

/**
 * The worksheet's calibration settings (ICP Expert's Concentrations panel): the correlation
 * coefficient limit, whether the blank is in the calibration, standard additions, reagent blank,
 * reslope and MultiCal, and how often the method recalibrates and reslopes.
 */
export async function readCalibrationSettings(zip) {
  const record = await readPart(zip, "Method/WorksheetRecord");
  const worksheet = await readPart(zip, "WorksheetICP");
  const rate = await readPart(zip, "Method/RecalibrationRate");
  const find = (graph, cls) => (graph ? [...graph.objects.values()].find((o) => endsWith(o, cls)) : undefined);
  const r = find(record, "WorksheetRecordDataType");
  const w = find(worksheet, "WorksheetICPDataType");
  const q = find(rate, "RecalRateParamaterDataType");
  const pick = (o, name) => (o ? member(o, name) ?? member(o, `<${name}>k__BackingField`) ?? null : null);
  return {
    correlationLimit: pick(r, "CorrelationCoefficientLimit"),
    includeBlank: pick(w, "IncludeBlankInCalibration"),
    standardAdditions: pick(r, "StandardAdditionsActive"),
    reagentBlank: pick(r, "ReagentBlankActive"),
    reslope: pick(r, "ReslopeEnabled"),
    multical: pick(r, "MulticalActive"),
    recalibrationRate: pick(q, "RecalibrationRate"),
    reslopeRate: pick(q, "ReslopeRate"),
  };
}

/**
 * Analyte columns from Method/NewElementWavelengths, keyed by ElementWavelength Id.
 * @returns {Promise<{ analytes, analyteById }>}
 */
export async function readAnalytes(zip) {
  const ewGraph = await readPart(zip, ELEMENT_WAVELENGTHS);
  if (!ewGraph) throw new Error("Missing Method/NewElementWavelengths in .esws");
  const analyteById = new Map();
  const analytes = [];
  for (const obj of ewGraph.objects.values()) {
    if (!endsWith(obj, "NewElementWavelengthDataType")) continue;
    const wavelength = member(member(obj, "Wavelength"), "value");
    if (wavelength == null) continue;
    const symbol = member(obj, "ElementSymbol");
    // ICP Expert disambiguates plasma views with a Label suffix ("Ba-A", "Sr-R",
    // "Cu-A"); the .xlsx column headers use this Label, not the bare element symbol.
    const label = member(obj, "Label") ?? symbol;
    const rawLabel = `${label} ${fmtWavelength(wavelength)} nm`;
    const range = member(obj, "CalibrationRange");
    const calMax = member(range, "Maximum");
    const calMin = member(range, "Minimum");
    const entry = {
      id: member(obj, "Id"),
      element: String(symbol),
      wavelength,
      rawLabel,
      key: normalizeAnalyteLabel(rawLabel),
      calMax,
      calMin,
      // The line's Calibration Fit row in ICP Expert: fit, weighted, through blank, the
      // calibration error a standard may miss by, and whether the range was set by hand.
      fit: decodeCalibrationFit(member(obj, "CalibrationFitType")),
      calError: member(range, "CalError") ?? null,
      rangeUserSet: member(range, "UserHasSet") ?? null,
      reslopeError: member(obj, "ReslopeError") ?? null,
    };
    analyteById.set(entry.id, entry);
    analytes.push(entry);
  }
  // Stable, deterministic column order: element symbol then wavelength.
  analytes.sort((a, b) => a.rawLabel.localeCompare(b.rawLabel, "en", { numeric: true }));
  analytes.forEach((a, i) => { a.col = numberToCol(4 + i); });
  return { analytes, analyteById };
}

/** Solution definitions across all *SolutionDefinitions parts, keyed by GUID Key. */
export async function readDefinitions(zip) {
  const defByKey = new Map();
  for (const part of DEFINITION_PARTS) {
    const graph = await readPart(zip, part);
    if (!graph) continue;
    for (const obj of graph.objects.values()) {
      if (!endsWith(obj, "SolutionDefinitionDataType")) continue;
      const key = member(obj, "Key");
      if (key == null) continue;
      defByKey.set(key, {
        name: member(obj, "Name"),
        dilution: member(obj, "Dilution") || 1,
        weight: member(obj, "Weight"),
        volume: member(obj, "Volume"),
        solType: member(member(obj, "SolType"), "value__"),
      });
    }
  }
  return defByKey;
}

/** Names of the Solution result parts, in run (numeric) order. */
export function solutionPartNames(zip) {
  return Object.keys(zip.files)
    .filter((n) => n.startsWith(SOLUTION_DIR) && !zip.files[n].dir && /Solution\d+$/.test(n))
    .sort((a, b) => solutionIndex(a) - solutionIndex(b));
}

/** True if a loaded JSZip looks like an ICP Expert .esws worksheet. */
export function isEswsZip(zip) {
  return Boolean(zip.file(ELEMENT_WAVELENGTHS) && zip.file("Summary"));
}

/** Cheap signature check on raw bytes: a ZIP ("PK\x03\x04") — caller confirms parts. */
export function looksLikeZip(u8) {
  return u8 && u8.length > 4 && u8[0] === 0x50 && u8[1] === 0x4b && u8[2] === 0x03 && u8[3] === 0x04;
}

/**
 * Parse a raw ICP Expert .esws export.
 * @param {ArrayBuffer|Uint8Array} data
 * @param {object} [opts]
 * @param {"adjusted"|"unadjusted"} [opts.kind="adjusted"] which concentration to emit
 * @returns {Promise<{ sheet, analytes, rows }>} same contract as icpoes-conc.mjs
 */
export async function parseIcpoesEsws(data, opts = {}) {
  const zip = await JSZip.loadAsync(data);
  if (!isEswsZip(zip)) throw new Error("Not an ICP Expert .esws worksheet (missing Method/NewElementWavelengths)");
  return parseIcpoesEswsZip(zip, opts);
}

/**
 * Parse an already-loaded JSZip (lets a caller reuse the unzip / detect first).
 * @param {JSZip} zip
 * @param {object} [opts] - { kind }
 * @returns {Promise<{ sheet, analytes, rows }>}
 */
export async function parseIcpoesEswsZip(zip, opts = {}) {
  return buildContract(await extractEsws(zip), opts.kind || "adjusted");
}

/**
 * Single-pass extraction of the measured run. The expensive NRBF parsing happens
 * once here; callers derive the adjusted/unadjusted views (buildContract) cheaply
 * and exploration views read the richer fields directly.
 *
 * @param {JSZip} zip
 * @returns {Promise<{ analytes, runs }>} where each run carries, per analyte key,
 *   { adjusted, unadjusted, intensity, rsd, over } plus solution metadata.
 */
export async function extractEsws(zip) {
  const { analytes, analyteById } = await readAnalytes(zip);
  const defByKey = await readDefinitions(zip);
  const solutionNames = solutionPartNames(zip);

  const runs = [];
  let rowNum = 1;
  for (const name of solutionNames) {
    const graph = await readPart(zip, name);
    const sol = graph.get(graph.root);
    if (!endsWith(sol, "NewSolutionData")) continue;
    const def = defByKey.get(member(sol, "SolutionDefinitionKey"));
    const label = def && def.name != null ? String(def.name) : "";
    if (label.trim() === "") continue;
    const dilution = def ? def.dilution || 1 : 1;
    // The reported (adjusted) concentration = unadjusted reading × Dilution ×
    // (Volume/Weight) for digestions. Weight=Volume=1 for direct water samples.
    const wv = def && def.weight > 0 && def.volume > 0 ? def.volume / def.weight : 1;
    const adjustFactor = dilution * wv;

    const measurements = {};
    for (const m of member(sol, "Measurements") || []) {
      if (!m || !m.members) continue;
      const analyte = analyteById.get(member(m, "ElementWavelengthId"));
      if (!analyte) continue;
      const conc = member(m, "ConcentrationCalculator");
      const adjusted = member(conc, "average");
      if (adjusted == null) {
        // Measured but no concentration → uncalibrated line (internal standards
        // like Sc/Y/Bi/Li). ICP Expert / the .xlsx show "Uncal"; the RESULTS
        // sheet treats that specially. Unmeasured analytes get no cell (NO DATA).
        if (member(m, "HasBeenMeasured")) measurements[analyte.key] = { uncal: true };
        continue;
      }
      const unadjusted = adjusted / adjustFactor;
      // Under range: a replicate read below the line's calibration minimum (0). This is ICP
      // Expert's "u" export flag exactly — 20,908 of 20,908 readings of a run checked against the
      // instrument's own export — which the .esws does not store; it is decided as it exports.
      const calMin = analyte.calMin ?? 0;
      const allReps = (member(m, "Replicates") || []).filter((r) => r && r.members);
      const reps = allReps.filter((r) => member(r, "IsIncluded") !== false);
      const under = reps.some((r) => typeof member(r, "Concentration") === "number" && member(r, "Concentration") < calMin);
      const intensity = member(member(m, "IntensityCalculator"), "average");
      const entry = {
        adjusted,
        unadjusted,
        intensity,
        rsd: member(conc, "rsd"),
        // Over-range: the unadjusted reading exceeded the top calibration standard.
        over: analyte.calMax != null && unadjusted > analyte.calMax,
        under,
      };
      // Every replicate unticked in ICP Expert (a standard taken off the curve there): no mean is
      // stored, so the replicates' own mean is kept beside the flag, for the curve to show it.
      if (intensity == null && allReps.length && !reps.length) {
        const values = allReps.map((r) => member(r, "Intensity")).filter((v) => typeof v === "number" && Number.isFinite(v));
        entry.instrumentExcluded = true;
        entry.excludedIntensity = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      }
      measurements[analyte.key] = entry;
    }

    rowNum += 1;
    runs.push({
      row: rowNum,
      part: name,
      solutionKey: member(sol, "SolutionKey"),
      label: label.trim(),
      isDilution: isDilution(label),
      dilutionFactor: dilutionFactor(label) || dilution,
      dilution,
      weight: def ? def.weight : null,
      volume: def ? def.volume : null,
      solType: def ? def.solType : null,
      measurements,
    });
  }

  return { analytes, runs, calibration: await readCalibrationSettings(zip) };
}

/** ICP Expert's Excel export writes every concentration to four decimals. */
export const EXPORT_DECIMALS = 4;
export const exportNumber = (value) => Math.round(value * 10 ** EXPORT_DECIMALS) / 10 ** EXPORT_DECIMALS;

/**
 * The flag ICP Expert's Excel export writes after a reading, as the lab pastes it: "o" over the
 * top standard, "Q" a QC check outside its line's method limits, "u" a replicate under the
 * calibration minimum. Checked against a run's own export: every "o", "Q" and "u" of 23,000
 * readings. The lab's workbooks read a flagged reading as text — below the reporting limit.
 */
export function exportFlag(m) {
  if (!m || m.uncal) return "";
  if (m.over) return "o";
  if (m.qcFail) return "Q";
  if (m.under) return "u";
  return "";
}

/**
 * Mark the QC checks that fail their method limits (ICP Expert's "Q"), from the method's QC
 * definitions (extractQcDefinitions): recovery = measured ÷ defined × 100 outside the line's
 * lower–upper limits. Mutates the extract's measurements; returns it.
 */
export function markQcFailures(extract, qcDefs) {
  if (!qcDefs || typeof qcDefs.get !== "function") return extract;
  for (const run of extract.runs) {
    const def = qcDefs.get(run.label);
    if (!def?.byAnalyte) continue;
    for (const [key, m] of Object.entries(run.measurements)) {
      const limit = def.byAnalyte.get(key);
      if (!limit || limit.active === false || !limit.definedConc || m.uncal || typeof m.unadjusted !== "number") continue;
      const recovery = (m.unadjusted / limit.definedConc) * 100;
      m.qcFail = recovery < limit.lowerLimit || recovery > limit.upperLimit;
    }
  }
  return extract;
}

/**
 * Build the icpoes-conc-compatible { sheet, analytes, rows } view from an extract.
 * Over-range cells are encoded like the .xlsx ("123.4 o") so isOverRangeValue() /
 * ingest treat them identically.
 */
export function buildContract(extract, kind = "adjusted") {
  const rows = extract.runs.map((r) => {
    const values = {};
    for (const [key, m] of Object.entries(r.measurements)) {
      if (m.uncal) { values[key] = "Uncal"; continue; }
      // As the instrument's Excel export gives it — four decimals, a flag after the number —
      // since that export is what the lab pastes into its workbooks.
      const value = exportNumber(kind === "unadjusted" ? m.unadjusted : m.adjusted);
      const flag = exportFlag(m);
      values[key] = flag ? `${value.toFixed(EXPORT_DECIMALS)} ${flag}` : value;
    }
    return { row: r.row, label: r.label, isDilution: r.isDilution, dilutionFactor: r.dilutionFactor, values };
  });
  return { sheet: kind === "unadjusted" ? "Unadjusted Conc" : "Raw Data", analytes: extract.analytes, rows };
}

function solutionIndex(name) {
  const m = name.match(/Solution(\d+)$/);
  return m ? Number(m[1]) : 0;
}
