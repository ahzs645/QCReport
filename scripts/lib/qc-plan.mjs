// The QC plan of a raw run: which solutions feed which QC row, worked out from the run's own
// sequence instead of a QC workbook's column B, and scored per batch.
//
// An ICP Expert run holds several batches, each after its own calibration. The sequence says what
// each batch is, through what the analyst typed into it:
//
//   - a WATER batch: NALS samples run straight (Weight = Volume = 1). Position 01 is the digest
//     method blank (LRB), 02 the digest LFB, 03 the sample, 04 its duplicate, 05 the LFM spike, and
//     "<03> - Dil. 10X" the LFM background (the sample at the spike's dilution). Scored on the
//     water template NALS_WTRICPOES_QC_XL_20250725_Rev1, unadjusted readings throughout.
//   - a SOLID batch: the same positions, but digested by mass — the analyst enters the sample
//     amount (g) as the Weight and the digestion tube (mL) as the Volume, so Volume ≠ Weight. Scored
//     on NALS_SOLIDICPOES_QC_XL_20250725_Rev1: the sample, duplicate, LFM background (the duplicate,
//     as the lab's copies have it) and spike are read as concentrations (mg/kg) against the solids
//     reportable limits, and the LFM spike's true value comes from the spike volume, stock and the
//     spike sample's mass (CODES B61) rather than the UNBC water.
//   - a DILUTION batch: a block that re-runs earlier samples at a dilution ("… - Dil. 100X") and
//     checks the instrument on the UNBC reference water: "UNBC Water …" is the sample, "… duplicate"
//     the duplicate and the LFM background (the same water), "… spiked …" the spike. The digest
//     blank and digest LFB stay empty — no digestion is being checked, only the run. Scored on the
//     water template, also for a soil's dilutions.
//
// The instrument checks (IPC blank, CCVs) come from the batch's own block; the instrument LFB,
// interference check and ICV from the block when it has them, else the nearest earlier block.
//
// Pure: an extractEsws() extract, the QC template's analytes and criteria in; plain data out.

import { calibrationBlocks } from "./qc-diagnostics.mjs";
import {
  QC_CHECKS,
  classify,
  correctedRecovery,
  recovery,
  rpd,
  trueValueFor,
} from "./qc-engine.mjs";
import { reportableValue } from "./formula-engine.mjs";
import { toNumber } from "./sheet-utils.mjs";
import { baseSampleId, isDilution, normalizeAnalyteLabel, normalizeSampleId } from "./raw-parsers/normalize.mjs";
import { COVERAGE_FACTOR, duplicateUncertainty, uncertaintyTable } from "./uncertainty.mjs";
import { EXPORT_DECIMALS, exportFlag, exportNumber } from "./raw-parsers/icpoes-esws.mjs";
import {
  CANFOR_PULP_ASH_REPORTABLE_LIMITS,
  QC_SUMMARY_ELEMENTS,
  REPORTED_METALS,
  SOLID_REPORTABLE_LIMITS,
  STANDING_COMMENTS,
  WATER_REPORTABLE_LIMITS,
} from "./data/qc-workbook-reference.mjs";

export { CANFOR_PULP_ASH_REPORTABLE_LIMITS, QC_SUMMARY_ELEMENTS, REPORTED_METALS, SOLID_REPORTABLE_LIMITS, WATER_REPORTABLE_LIMITS };

/** The QC workbook templates, by the material they score. */
export const QC_TEMPLATES = Object.freeze({
  water: "NALS_WTRICPOES_QC_XL_20250725_Rev1",
  solid: "NALS_SOLIDICPOES_QC_XL_20250725_Rev1",
  // The solids template for Canfor's pulp ash: its RLs typed at 40× (see CANFOR_PULP_ASH_REPORTABLE_LIMITS).
  canfor: "NALS_CanforPULPASH_QC_XL_20250725_Rev1",
});

/** A pulp-ash batch ("A05 Pulp 1", "A04 Method Blank (Pulp)") goes on the Canfor template. */
const PULP = /\bpulp\b/i;

/** Column A of each template's BATCH band, by role. */
export const WORKBOOK_ROLE_LABELS = Object.freeze({
  water: Object.freeze({
    ipcBlank: "IPC Blank after Calibration (NALS Blank)",
    ccvCalib: "IPC CCV5 after Calibration",
    ccvBatch: "IPC CCV5 after Batch",
    lrb: "Digest Method Blank (LRB)",
    digestLfb: "Digest LFB",
    sample: "SAMPLE, RPD Calculated",
    duplicate: "SAMPLE DUPLICATE, RPD Calculated",
    lfmBackground: "LFM Background (10X Dil. of Sample)",
    lfmSpike: "LFM Spike",
    instLfb: "Instrument LFB",
    interference: "Instrument Interference Check",
    icv: "Instrument ICV",
  }),
  solid: Object.freeze({
    ipcBlank: "IPC Blank after Calibration (NALS Blank)",
    ccvCalib: "IPC CCV5 after Calibration",
    ccvBatch: "IPC CCV5 after Batch",
    lrb: "Digest Method Blank (LRB)",
    digestLfb: "Digest LFB",
    sample: "SAMPLE, RPD Calculated",
    duplicate: "SAMPLE DUPLICATE, RPD Calculated",
    lfmBackground: "LFM Background Sample Matrix",
    lfmSpike: "LFM Spike",
    instLfb: "Instrument LFB",
    interference: "Instrument Interference Check",
    icv: "Instrument ICV",
  }),
});

/** The band's roles, top to bottom. */
export const PLAN_ROLES = Object.freeze([
  "ipcBlank", "ccvCalib", "ccvBatch", "lrb", "digestLfb", "sample",
  "duplicate", "lfmBackground", "lfmSpike", "instLfb", "interference", "icv",
]);

/** Which checks are the digestion's and which the instrument's (they are judged separately). */
export const CHECK_GROUPS = Object.freeze({
  instrument: Object.freeze(["ipcBlank", "ccvCalib", "ccvBatch", "instLfb", "interference", "icv"]),
  digest: Object.freeze(["lrb", "digestLfb", "duplicate", "lfmSpike"]),
});

/** The solids template's spike set-up (BATCH B17–B21), where the run does not say otherwise. */
export const DEFAULT_SOLID_SPIKE = Object.freeze({
  tubeVolume: 15, // mL — ENTER DIGESTION TUBE VOLUME
  stock: 100, // mg/L — ENTER SPIKE CONCENTRATION ALL METALS
  stockHg: 10000, // µg/L — ENTER SPIKE CONCENTRATION Hg
  spikeVolume: 0.15, // mL — ENTER SPIKE VOLUME
  sampleAmount: null, // g — ENTER DIGESTION SPIKE SAMPLE AMOUNT (the spike's own weight)
});

/** The solids template's ranges that differ from the water one (its CODES rows 46/52). */
export const SOLID_RPD_LIMIT = 30;

// ── the sequence ───────────────────────────────────────────────────────────────

const NALS_POSITION = /(\d{4}\s*NALS\s*\d+)\s+([A-Z])\s*(\d{1,3})\b/i;
const UNBC = /\bUNBC\s*water\b/i;
const LFM_BACKGROUND = /\bLFM\s*Background\b/i;
const DUP = /\bdup(licate)?\b/i;
const SPIKED = /spik/i;
const IPC_BLANK = /\bIPC\s*Blank\b/i;
const CCV_MAIN = /\bCCV\s*(5\b|500\s*ppb)/i;
const CCV_ANY = /\bCCV\b/i;
const INST_LFB = /lab\s*fortified\s*blank|\bLFB\b/i;
const INTERFERENCE = /interference\s*check/i;
const ICV = /\bICV\s*LVL|^\s*ICV\b/i;

/** "2026NALS02965 A05 - Dil. 10X" → { id: "2026NALS02965", letter: "A", position: 5 }. */
export function parsePosition(label) {
  const m = String(label ?? "").match(NALS_POSITION);
  return m ? { id: m[1].replace(/\s+/g, ""), letter: m[2].toUpperCase(), position: Number(m[3]) } : null;
}

/** A solution digested by mass: the analyst entered its amount (g) and tube volume (mL). */
export function isSolidRun(run) {
  const w = Number(run?.weight);
  const v = Number(run?.volume);
  return w > 0 && v > 0 && Math.abs(v / w - 1) > 1e-9;
}

const hasData = (run) => run?.measurements && Object.keys(run.measurements).length > 0;
const isNals = (run) => Boolean(parsePosition(run.label));
const isUnbc = (run) => UNBC.test(run.label);
const isInstLfb = (run) => INST_LFB.test(run.label) && !isNals(run) && !isUnbc(run);
const isInterference = (run) => INTERFERENCE.test(run.label);
const isIcv = (run) => ICV.test(run.label) && !INST_LFB.test(run.label) && !INTERFERENCE.test(run.label) && !SPIKED.test(run.label);

/** Pick an instrument check for a block: inside it, else the nearest earlier block, else later. */
function nearest(runs, block, predicate) {
  for (let i = block.start; i < block.end; i += 1) if (hasData(runs[i]) && predicate(runs[i])) return i;
  for (let i = block.start - 1; i >= 0; i -= 1) if (hasData(runs[i]) && predicate(runs[i])) return i;
  for (let i = block.end; i < runs.length; i += 1) if (hasData(runs[i]) && predicate(runs[i])) return i;
  return null;
}

function firstIn(runs, indices, predicate) {
  for (const i of indices) if (hasData(runs[i]) && predicate(runs[i])) return i;
  return null;
}

function lastIn(runs, indices, predicate) {
  for (let k = indices.length - 1; k >= 0; k -= 1) if (hasData(runs[indices[k]]) && predicate(runs[indices[k]])) return indices[k];
  return null;
}

/** The instrument rows every batch in a block shares. */
function instrumentRoles(runs, block, indices) {
  const ccvs = indices.filter((i) => hasData(runs[i]) && CCV_MAIN.test(runs[i].label));
  const anyCcv = ccvs.length ? ccvs : indices.filter((i) => hasData(runs[i]) && CCV_ANY.test(runs[i].label));
  const interference = nearest(runs, block, isInterference);
  // The instrument LFB is run as a pair with the interference check (same 1 ppm ICV prep);
  // the lab takes the LFB beside the IC it scores, not a later lone LFB.
  // So is the ICV: a block without instrument checks of its own (a dilution block) takes the
  // set the IC was run with, not a later lone LFB or ICV.
  let instLfb = null;
  let icv = null;
  if (interference != null) {
    const icBlock = calibrationBlocks(runs).find((b) => interference >= b.start && interference < b.end);
    const pairIndices = [];
    if (icBlock) for (let i = icBlock.start; i < icBlock.end; i += 1) pairIndices.push(i);
    instLfb = firstIn(runs, pairIndices, isInstLfb);
    icv = firstIn(runs, pairIndices, isIcv);
  }
  return {
    ipcBlank: firstIn(runs, indices, (run) => IPC_BLANK.test(run.label)),
    ccvCalib: anyCcv.length ? anyCcv[0] : null,
    ccvBatch: anyCcv.length > 1 ? anyCcv[anyCcv.length - 1] : null,
    instLfb: instLfb ?? nearest(runs, block, isInstLfb),
    interference,
    icv: icv ?? nearest(runs, block, isIcv),
  };
}

/**
 * Split a run into QC batches and assign every role of each.
 * @param {{ runs: Array }} extract extractEsws() output
 * @returns {Array<{ id, letter, label, blockIndex, material, template, dilutionOf, roles, solid, samples, notes }>}
 *   roles: { [role]: run index | null }
 */
/** A soil batch's spike set-up, from its spike and digest-LFB rows (the template's defaults where they say nothing). */
function solidSetup(runs, roles, spikeDefaults) {
  const spikeRun = roles.lfmSpike != null ? runs[roles.lfmSpike] : null;
  const lfbRun = roles.digestLfb != null ? runs[roles.digestLfb] : null;
  return {
    ...spikeDefaults,
    tubeVolume: spikeRun?.volume > 0 ? spikeRun.volume : spikeDefaults.tubeVolume,
    sampleAmount: spikeRun?.weight > 0 ? spikeRun.weight : null,
    // The digest LFB is entered with the spike volume as its "weight" (0.15 mL into 15 mL).
    spikeVolume: lfbRun && lfbRun.weight > 0 && lfbRun.weight < 1 ? lfbRun.weight : spikeDefaults.spikeVolume,
  };
}

export function planQcBatches(extract, { solid: solidDefaults } = {}) {
  const runs = extract.runs;
  const spikeDefaults = { ...DEFAULT_SOLID_SPIKE, ...(solidDefaults?.spike || {}) };
  const batches = [];
  for (const block of calibrationBlocks(runs)) {
    const indices = [];
    // Runs added from another worksheet are offered for a row, never planned into a batch.
    for (let i = block.start; i < block.end; i += 1) if (!runs[i].imported) indices.push(i);
    const instrument = instrumentRoles(runs, block, indices);
    const nals = indices.filter((i) => hasData(runs[i]) && isNals(runs[i]));
    const unbc = indices.filter((i) => hasData(runs[i]) && isUnbc(runs[i]));
    const unbcDup = unbc.find((i) => DUP.test(runs[i].label)) ?? null;
    const unbcSpike = unbc.find((i) => SPIKED.test(runs[i].label)) ?? null;

    // Batches of NALS positions run straight (not a dilution), by batch letter.
    const groups = new Map();
    for (const i of nals) {
      const pos = parsePosition(runs[i].label);
      if (!groups.has(pos.letter)) groups.set(pos.letter, []);
      groups.get(pos.letter).push(i);
    }
    const straight = [...groups.entries()].filter(([, rows]) =>
      rows.some((i) => !isDilution(runs[i].label) && parsePosition(runs[i].label).position <= 5),
    );

    for (const [letter, rows] of straight) {
      const at = (n) =>
        rows.find((i) => !isDilution(runs[i].label) && parsePosition(runs[i].label).position === n) ?? null;
      const material = rows.some((i) => isSolidRun(runs[i])) ? "solid" : "water";
      const roles = { ...instrument, lrb: at(1), digestLfb: at(2), sample: at(3), duplicate: at(4), lfmSpike: at(5), lfmBackground: null };
      const notes = [];
      // Some batches name their QC rows instead ("A06 Pulp 1 dup", "A08 Pulp 1 MS"): a label that
      // says duplicate or matrix spike wins over its position, and the sample is the row with the
      // same name ("A05 Pulp 1").
      const straightRows = rows.filter((i) => !isDilution(runs[i].label) && !UNBC.test(runs[i].label));
      const nameOf = (i) => String(runs[i].label).replace(NALS_POSITION, "").replace(DUP, "").replace(/\b(MS|matrix spike|spiked?|trip(licate)?)\b/gi, "").trim().toLowerCase();
      const namedDup = straightRows.find((i) => DUP.test(runs[i].label));
      const namedSpike = straightRows.find((i) => /\bMS\b|matrix\s*spike/i.test(runs[i].label));
      if (namedDup != null && namedDup !== roles.duplicate) {
        const base = nameOf(namedDup);
        const sample = straightRows.find((i) => i !== namedDup && nameOf(i) === base && !/\bMS\b|matrix\s*spike|\btrip/i.test(runs[i].label));
        roles.duplicate = namedDup;
        if (sample != null) roles.sample = sample;
        notes.push(`The labels name the duplicate (${runs[namedDup].label}) away from position 04 — the sample, duplicate and spike rows follow the labels; check them.`);
      }
      if (namedSpike != null && namedSpike !== roles.lfmSpike) roles.lfmSpike = namedSpike;
      // A named triplicate ("A07 Pulp 1 trip") is not a band row, but answers a failed duplicate.
      const triplicate = straightRows.find((i) => /\btrip(licate)?\b/i.test(runs[i].label)) ?? null;
      // A batch that names its LFM background ("B05 LFM Background - Dil. 10X") names its sample:
      // the QC set is that position, the next row (its duplicate) and the first diluted row after
      // them (the spike) — wherever 03–05 are missing or hold other samples. Where two sets are
      // named, the lab's workbooks take the later one.
      const namedBackgrounds = rows.filter((i) => LFM_BACKGROUND.test(runs[i].label) && hasData(runs[i]));
      let namedBackground = null;
      if (namedDup == null && namedBackgrounds.length) {
        namedBackground = namedBackgrounds[namedBackgrounds.length - 1];
        const position = parsePosition(runs[namedBackground].label).position;
        const byPosition = (x, y) => parsePosition(runs[x].label).position - parsePosition(runs[y].label).position;
        const sample = straightRows.find((i) => parsePosition(runs[i].label).position === position) ?? null;
        if (sample != null && sample !== roles.sample) {
          const after = straightRows.filter((i) => parsePosition(runs[i].label).position > position).sort(byPosition);
          const spike = after.find((i) => runs[i].dilution > 1) ?? null;
          roles.sample = sample;
          roles.duplicate = after.find((i) => i !== spike) ?? null;
          if (spike != null) roles.lfmSpike = spike;
          const others = namedBackgrounds.slice(0, -1).map((i) => runs[i].label);
          notes.push(
            `The run names ${runs[namedBackground].label}: the sample, duplicate and spike rows follow it, not positions 03–05` +
              (others.length ? ` (it also names ${others.join(", ")} — choose that set below if it is the batch's).` : "."),
          );
        }
      }
      if (material === "solid") {
        roles.lfmBackground = roles.duplicate;
      } else if (roles.sample != null) {
        // The sample at the spike's dilution, else any dilution of it, else the sample itself. The
        // dilutions are often run in a later block, with the run's other re-runs, so the whole run
        // is searched, nearest first.
        const base = normalizeSampleId(baseSampleId(runs[roles.sample].label));
        const dilutions = runs
          .map((_, i) => i)
          .filter((i) => hasData(runs[i]) && isDilution(runs[i].label) && normalizeSampleId(baseSampleId(runs[i].label)) === base)
          .sort((x, y) => Math.abs(x - roles.sample) - Math.abs(y - roles.sample));
        const spikeDilution = roles.lfmSpike != null ? runs[roles.lfmSpike].dilution : null;
        const named = namedBackground != null && parsePosition(runs[namedBackground].label).position === parsePosition(runs[roles.sample].label).position ? namedBackground : null;
        roles.lfmBackground = named ?? dilutions.find((i) => runs[i].dilution === spikeDilution) ?? dilutions[0] ?? roles.sample;
        if (roles.lfmBackground === roles.sample && spikeDilution > 1) {
          notes.push("No dilution of the sample at the spike's dilution — the undiluted sample stands in as the LFM background.");
        }
      }
      const solid = material === "solid" ? solidSetup(runs, roles, spikeDefaults) : null;
      const ids = new Set(rows.map((i) => parsePosition(runs[i].label).id));
      const samples = rows.filter((i) => parsePosition(runs[i].label).position > 5);
      for (const role of ["lrb", "digestLfb", "sample", "duplicate", "lfmSpike"]) {
        if (roles[role] == null) notes.push(`No position ${["lrb", "digestLfb", "sample", "duplicate", "lfmSpike"].indexOf(role) + 1} in batch ${letter} — its row stays empty.`);
      }
      batches.push({
        id: `${block.index}-${letter}`,
        letter,
        label: `Batch ${letter} · ${[...ids].join(", ")}`,
        blockIndex: block.index,
        material,
        template: material === "solid" && rows.some((i) => PULP.test(runs[i].label)) ? "canfor" : material,
        dilutionOf: null,
        roles,
        triplicate,
        solid,
        samples,
        notes,
      });
    }

    // A block of dilutions checked on the UNBC water.
    const diluted = nals.filter((i) => !straight.some(([, rows]) => rows.includes(i)));
    if (unbcDup != null || unbcSpike != null || (diluted.length && !straight.length)) {
      const unbcSample = unbc.find((i) => !DUP.test(runs[i].label) && !SPIKED.test(runs[i].label)) ?? null;
      const letters = [...new Set(diluted.map((i) => parsePosition(runs[i].label).letter))];
      const ids = [...new Set(diluted.map((i) => parsePosition(runs[i].label).id))];
      const factors = [...new Set(diluted.map((i) => runs[i].dilution).filter((f) => Number.isFinite(f) && f > 1))];
      const notes = [];
      if (unbcSample == null) notes.push("No UNBC water in this block to check the dilutions against.");
      if (unbcDup == null) notes.push("No UNBC water duplicate in this block.");
      if (unbcSpike == null) notes.push("No spiked UNBC water in this block.");
      batches.push({
        id: `${block.index}-dil`,
        // As the analysts name a dilution batch: its letters and the dilution, "L&M_10X Dil".
        letter: letters.length ? `${letters.join("&")}${factors.length === 1 ? `_${factors[0]}X Dil` : ""}` : "",
        label: `Dilutions${ids.length ? ` · ${ids.join(", ")}` : ""}`,
        blockIndex: block.index,
        material: "dilution",
        template: "water",
        dilutionOf: diluted.some((i) => isSolidRun(runs[i])) ? "solid" : "water",
        roles: {
          ...instrument,
          lrb: null,
          digestLfb: null,
          sample: unbcSample,
          duplicate: unbcDup,
          lfmBackground: unbcDup ?? unbcSample,
          lfmSpike: unbcSpike,
        },
        solid: null,
        samples: diluted,
        notes,
      });
    }
  }
  return batches;
}

// ── scoring ────────────────────────────────────────────────────────────────────

const SOLID_RL = new Map(SOLID_REPORTABLE_LIMITS.map(([line, rl, below]) => [normalizeAnalyteLabel(line), { rl, below }]));
const CANFOR_RL = new Map(CANFOR_PULP_ASH_REPORTABLE_LIMITS.map(([line, rl, below]) => [normalizeAnalyteLabel(line), { rl, below }]));
const WATER_RL = new Map(WATER_REPORTABLE_LIMITS.map(([line, rl, below]) => [normalizeAnalyteLabel(line), { rl, below }]));

/**
 * The analytes with their water RLs: the QC workbook's own where it carries them (a dropped
 * workbook), else the lab's CODES table — the bundled blank template's RL cells are formulas
 * with no cached value, so they read empty.
 */
export function withReportableLimits(analytes) {
  return analytes.map((a) => {
    const has = (typeof a.detectionLimit === "number" || (typeof a.detectionLimit === "string" && a.detectionLimit !== "")) && a.belowLabel;
    if (has) return a;
    const ref = WATER_RL.get(a.key);
    return ref ? { ...a, detectionLimit: ref.rl, belowLabel: ref.below } : a;
  });
}

const exported = exportNumber;

/** The rows read as concentrations (mg/kg) against the solids RL in the solids template. */
const SOLID_CONC_ROLES = new Set(["sample", "duplicate", "lfmBackground", "lfmSpike", "triplicate"]);

/** Rows whose over-range readings the lab replaces with the sample's dilution. */
const SUBSTITUTABLE_ROLES = new Set(["sample", "duplicate", "lfmBackground", "lfmSpike"]);

/** An emission line's element name ("Ti 336.122 nm" → "Titanium"), from the summary's own table. */
const ELEMENT_OF_SYMBOL = new Map(QC_SUMMARY_ELEMENTS.map(([element, , line]) => [line.split(" ")[0].replace(/-.*$/, ""), element]));
const elementOf = (label) => ELEMENT_OF_SYMBOL.get(String(label).split(" ")[0].replace(/-.*$/, "")) ?? null;

/** The re-runs of a solution at a dilution, least diluted first. */
function dilutionsOf(runs, index) {
  const base = normalizeSampleId(baseSampleId(runs[index].label));
  return runs
    .map((run, i) => ({ run, i }))
    .filter(({ run, i }) => i !== index && isDilution(run.label) && normalizeSampleId(baseSampleId(run.label)) === base)
    .sort((x, y) => (x.run.dilutionFactor || 1) - (y.run.dilutionFactor || 1))
    .map(({ i }) => i);
}

/** The raw reading of one run × line as the instrument exports it ("0.0012 u", "12.3 o", "Uncal"). */
export function rawReading(run, key, kind = "unadjusted") {
  const m = run?.measurements?.[key];
  if (!m) return null;
  if (m.uncal) return "Uncal";
  const value = kind === "adjusted" ? m.adjusted : m.unadjusted;
  if (value == null) return null;
  const shown = exported(value);
  const flag = exportFlag(m);
  return flag ? `${shown.toFixed(EXPORT_DECIMALS)} ${flag}` : shown;
}

function reportable(raw, limit) {
  const value = reportableValue(raw, { detectionLimit: limit.rl, belowLabel: limit.below });
  const below = String(value) === String(limit.below);
  return { reportable: value, calcValue: below ? 0 : toNumber(value), below };
}

/** The spike amounts of a solids batch (CODES B61/C61 and B62/C62). */
export function solidSpikeAmounts(solid) {
  if (!solid) return null;
  const { tubeVolume, stock, stockHg, spikeVolume, sampleAmount } = solid;
  const lfm = sampleAmount > 0 && spikeVolume > 0 ? (tubeVolume / sampleAmount) / (tubeVolume / spikeVolume) : null;
  const lfb = spikeVolume > 0 ? 1 / ((tubeVolume / spikeVolume) * 10) : null;
  return {
    lfm: lfm == null ? null : lfm * stock,
    lfmHg: lfm == null ? null : lfm * stockHg,
    lfb: lfb == null ? null : lfb * stock,
    lfbHg: lfb == null ? null : lfb * stockHg,
  };
}

/**
 * Score one planned batch.
 * @param {object} batch planQcBatches() entry
 * @param {{ runs }} extract
 * @param {object} options
 * @param {Array<{label,key,detectionLimit,belowLabel}>} options.analytes the QC template's lines and RLs
 * @param {object} options.criteria parseQcCriteria() / DEFAULT_QC_CRITERIA
 * @returns {{ checks, summary }} same shape as runQcCheck(), each result also carrying calcValue and raw
 */
export function scorePlannedBatch(batch, extract, { analytes: given, criteria, uncertainty = null, solid: solidOptions = null }) {
  const uTable = uncertainty?.lines ? uncertaintyTable(uncertainty.lines) : undefined;
  const k = Number.isFinite(uncertainty?.k) ? uncertainty.k : COVERAGE_FACTOR;
  const analytes = withReportableLimits(given);
  const runs = extract.runs;
  const solid = batch.material === "solid";
  const amounts = solid ? solidSpikeAmounts(batch.solid) : null;
  const reportedHere = new Set(REPORTED_METALS[batch.template] ?? REPORTED_METALS[solid ? "solid" : "water"]);
  const isHg = (label) => /^Hg /.test(label);

  // role -> key -> { reportable, calcValue, raw, adjusted }
  const measured = new Map();
  for (const role of [...PLAN_ROLES, "triplicate"]) {
    const index = role === "triplicate" ? batch.triplicate ?? null : batch.roles[role];
    if (index == null) continue;
    const run = runs[index];
    const perAnalyte = {};
    const dilutions = SUBSTITUTABLE_ROLES.has(role) ? dilutionsOf(runs, index) : [];
    for (const a of analytes) {
      const asConc = solid && SOLID_CONC_ROLES.has(role);
      const limit = asConc
        ? (batch.template === "canfor" ? CANFOR_RL : SOLID_RL).get(a.key) ?? { rl: a.detectionLimit, below: a.belowLabel }
        : { rl: a.detectionLimit, below: a.belowLabel };
      let source = run;
      let kind = asConc ? "adjusted" : "unadjusted";
      // An over-range reading is answered by the sample's dilution, as the analyst pastes it
      // (the yellow cells): the least-diluted re-run that reads inside the curve, as reported —
      // for the elements the template reports (both their lines). An element nobody reports keeps
      // its over-range reading, as in the lab's copies.
      if (run.measurements?.[a.key]?.over && reportedHere.has(elementOf(a.label))) {
        const answer = dilutions.find((i) => {
          const m = runs[i].measurements?.[a.key];
          return m && !m.uncal && !m.over && m.adjusted != null;
        });
        if (answer != null) {
          source = runs[answer];
          kind = "adjusted";
        }
      }
      const raw = rawReading(source, a.key, kind);
      const m = source.measurements?.[a.key];
      perAnalyte[a.key] = {
        ...reportable(raw, limit),
        raw,
        adjusted: m && !m.uncal ? m.adjusted ?? null : null,
        rl: limit.rl,
        substitutedFrom: source === run ? null : source.label,
      };
    }
    measured.set(role, perAnalyte);
  }

  const labels = WORKBOOK_ROLE_LABELS[solid ? "solid" : "water"];
  const rpdRange = solid ? [0, Number.isFinite(solidOptions?.rpdLimit) ? solidOptions.rpdLimit : SOLID_RPD_LIMIT] : criteria.ranges.rpd;
  const checks = [];
  let pass = 0;
  let fail = 0;
  for (const [key, def] of Object.entries(QC_CHECKS)) {
    const values = measured.get(key);
    if (!values) continue;
    const results = [];
    for (const a of analytes) {
      const m = values[a.key];
      let metric = null;
      let unit = null;
      let status = "n/a";
      let note = null;
      let extra = {};
      if (def.kind === "blank") {
        status = m.below ? "PASS" : "FAIL";
        if (def.matrixComparison && status === "FAIL") {
          const sample = measured.get("sample")?.[a.key]?.calcValue;
          const verdict = lrbComparison(m.calcValue, sample, a.detectionLimit, criteria.matrixBlank, solid ? batch.solid : null);
          extra = { matrixVerdict: verdict.matrixVerdict, rlVerdict: verdict.rlVerdict, acceptable: verdict.acceptable };
          note = verdict.note;
        }
      } else if (def.kind === "recovery") {
        metric = recovery(m.calcValue, trueValueFor(a.label, def.trueKey, criteria));
        unit = "%recovery";
        status = classify(metric, criteria.ranges[def.range]);
      } else if (def.kind === "correctedRecovery") {
        const blank = measured.get(def.blankKey)?.[a.key];
        const blankValue = blank?.calcValue ?? 0;
        let trueValue = trueValueFor(a.label, def.trueKey, criteria);
        if (solid && key === "lfmSpike" && amounts?.lfm != null) trueValue = isHg(a.label) ? amounts.lfmHg : amounts.lfm;
        if (solid && key === "digestLfb" && amounts?.lfb != null) trueValue = isHg(a.label) ? amounts.lfbHg : amounts.lfb;
        extra = { trueValue };
        // The workbook only tests the 30 % rule when the background reads above its RL.
        if (def.spikeMatrixCheck && blank && !blank.below && blankValue > 0 && trueValue / blankValue < criteria.lfmSpikeMinMatrix) {
          unit = "Spike < 30% of Sample Matrix";
          status = "FAIL";
          note = "spike < 30% of sample background — recovery not meaningful";
          extra.spikeBelowMatrix = true;
        } else {
          metric = correctedRecovery(m.calcValue, blankValue, trueValue);
          unit = "%recovery";
          status = classify(metric, criteria.ranges[def.range]);
        }
      } else if (def.kind === "rpd") {
        const other = measured.get(def.pairKey)?.[a.key];
        if (other) {
          const r = rpd(other.calcValue, m.calcValue);
          metric = r.value;
          unit = r.note || "%RPD";
          status = r.value === null ? (r.note === "Both <RL" ? "PASS" : "n/a") : classify(r.value, rpdRange);
          extra = { pair: [other.calcValue, m.calcValue], rl: m.rl };
          // A failed duplicate the triplicate answers: the sample and triplicate agree.
          const trip = measured.get("triplicate")?.[a.key];
          if (trip && status === "FAIL") {
            const t = rpd(other.calcValue, trip.calcValue);
            extra.triplicate = { label: runs[batch.triplicate].label, rpd: t.value, pass: t.value === null ? t.note === "Both <RL" : classify(t.value, rpdRange) === "PASS" };
          }
          // Waters carry an uncertainty budget: show the pair's U(c) on every line it covers.
          if (!solid && other.calcValue != null && m.calcValue != null) {
            const r1 = other.adjusted ?? other.calcValue;
            const r2 = m.adjusted ?? m.calcValue;
            const u = duplicateUncertainty(r1, r2, a.label, k, uTable);
            if (u) extra.uncertainty = u;
          }
        }
      }
      if (key === "interference" && (m.reportable === "over-range" || (typeof m.raw === "string" && /\so$/.test(m.raw)))) {
        // The interferents themselves read over the top standard in the IC solution.
        extra.icMetal = true;
        note = note ?? "IC Metal — the interferent itself, over range in the check solution";
      }
      results.push({ analyte: a.label, key: a.key, reportable: m.reportable, calcValue: m.calcValue, raw: m.raw, substitutedFrom: m.substitutedFrom, metric, unit, status, note, ...extra });
      if (status === "PASS") pass += 1;
      else if (status === "FAIL") fail += 1;
    }
    const index = batch.roles[key];
    checks.push({ key, role: labels[key], rawLabel: runs[index].label, run: index, kind: def.kind, results });
  }
  // The band exactly as scored: what the workbook's green (and, for solids, purple) cells hold.
  const band = {};
  for (const [role, values] of measured) {
    if (role === "triplicate") continue;
    const out = { label: runs[batch.roles[role]].label, values: {}, substituted: {} };
    for (const a of analytes) {
      const m = values[a.key];
      out.values[a.label] = m.raw;
      if (m.substitutedFrom) out.substituted[a.label] = m.substitutedFrom;
    }
    band[role] = out;
  }
  return { checks, summary: { pass, fail, total: pass + fail }, band };
}

/**
 * The digest blank's comparisons (BATCH rows 31–32 water, 115–116 solids). Solids put the blank
 * into the sample's units first: LRB × (tube volume ÷ spike sample amount × 10).
 */
export function lrbComparison(blank, sample, rl, matrixBlank, solid = null) {
  const pct = matrixBlank?.matrixPct ?? 10;
  const multiple = matrixBlank?.rlMultiple ?? 2.2;
  const blankInSampleUnits = solid && solid.sampleAmount > 0 ? blank * ((solid.tubeVolume / solid.sampleAmount) * 10) : blank;
  const hasSample = typeof sample === "number" && sample > 0;
  const matrixOk = hasSample && (blankInSampleUnits / sample) * 100 < pct;
  const rlOk = typeof rl === "number" && rl > 0 && blank < multiple * rl;
  const matrixVerdict = hasSample ? (matrixOk ? `<${pct}% Matrix` : `>${pct}% Matrix`) : null;
  const rlVerdict = typeof rl === "number" && rl > 0 ? (rlOk ? `<${multiple}X RL` : `>${multiple}X RL`) : null;
  const acceptable = matrixOk || rlOk;
  return {
    acceptable,
    matrixOk,
    rlOk,
    matrixVerdict,
    rlVerdict,
    note: [matrixVerdict, rlVerdict].filter(Boolean).join(" · ") + (acceptable ? " — acceptable" : ""),
  };
}

// ── the summary table ──────────────────────────────────────────────────────────

/** The SUMMARY TABLE's columns, in order. */
export const SUMMARY_COLUMNS = Object.freeze([
  { key: "ipcBlank", label: "IPC Blank after Calibration (NALS Blank)", group: "instrument" },
  { key: "ccvCalib", label: "IPC CCV5 after Calibration", group: "instrument" },
  { key: "ccvBatch", label: "IPC CCV5 after Batch", group: "instrument" },
  { key: "lrb", label: "Digest Method Blank (LRB)", group: "digest" },
  { key: "digestLfb", label: "Digest LFB", group: "digest" },
  { key: "duplicate", label: "SAMPLE DUPLICATE, RPD Calculated", group: "digest" },
  { key: "lfmSpike", label: "LFM Spike", group: "digest" },
  { key: "instLfb", label: "Instrument LFB", group: "instrument" },
  { key: "interference", label: "Instrument Interference Check", group: "instrument" },
  { key: "icv", label: "Instrument ICV", group: "instrument" },
  { key: "lrbMatrix", label: "Digest Method Blank Comparison to Sample Matrix", group: "digest" },
  { key: "lrbRl", label: "Digest Method Blank Comparison to 2.2X RL", group: "digest" },
]);

/**
 * The "Possible Comment Conditions" legend of the SUMMARY TABLE (R54:R61), plus the measurement
 * uncertainty reading the lab applies to a failed water duplicate.
 */
export const COMMENT_CONDITIONS = Object.freeze([
  { code: "a", legend: "IPCs are good, spike must be matrix relatated (SOP 8.1.1.3)", text: "IPCs are good, spike must be matrix related (SOP 8.1.1.3)" },
  { code: "b", legend: "Spike < 30% of Sample Matrix", text: "Spike < 30% of Sample Matrix" },
  { code: "c", legend: "Digest LRB <10% Matrix", text: "Digest LRB <10% Matrix (Pass)" },
  { code: "d", legend: "Digest LRB <2.2X RL", text: "Digest LRB <2.2X RL (Pass)" },
  { code: "e", legend: "Duplicate within 2.2X RL", text: "Duplicates within 2.2X RL" },
  { code: "f", legend: "IPC Blank within 2.2X RL", text: "IPC Blank within 2.2X RL" },
  { code: "u", legend: "Duplicate within measurement uncertainty (k=2, waters)", text: "Duplicate within uncertainty U(c), k=2" },
  // Not in the workbook's legend, but how the analysts write them (2026 QC workbooks):
  // a recovery that rounds to its limit passes ("Instrument ICV rounded to 105 (Pass). Results
  // will be reported with one less decimal place"), and a failure nothing explains is stated,
  // with what to do ("Duplicates Failed (RPD 71%)", "LFB (Failed) need to redigest for Cr").
  { code: "r", legend: "Recovery rounds to its limit (Pass); reported with one less decimal place", text: "{check} rounded to {limit} (Pass). Results will be reported with one less decimal place" },
  { code: "x", legend: "A failure no condition explains, stated with what to do", text: "{failure}" },
  { code: "t", legend: "Duplicate failed, the sample and its triplicate agree (Pass)", text: "{sample} and {triplicate} are good (Pass)" },
]);

const CONDITION = Object.fromEntries(COMMENT_CONDITIONS.map((c) => [c.code, c]));

function inRange(value, range) {
  return typeof value === "number" && Number.isFinite(value) && value >= range[0] && value <= range[1];
}

/** The recovery checks and their acceptance ranges, as the SUMMARY TABLE scores them. */
const RECOVERY_RANGES = (criteria) => [
  ["ccvCalib", criteria.ranges.ccv],
  ["ccvBatch", criteria.ranges.ccv],
  ["digestLfb", criteria.ranges.lfb],
  ["instLfb", criteria.ranges.lfb],
  // (Not the interference check: the analysts leave its failures be, rounded or not.)
  ["icv", criteria.ranges.icv],
];
const ROUNDED_NAME = { ccvCalib: "CCV5 after calibration", ccvBatch: "CCV5 after batch", digestLfb: "Digest LFB", instLfb: "Instrument LFB", interference: "Interference check", icv: "Instrument ICV" };

/**
 * The failures no condition explains, in the analysts' words: what failed and what it calls for
 * ("Digest LFB failed, redigest and rerun for Cr"; "CCV5 after batch failed, Instrument ICV
 * failed, rerun the samples for S"; "Duplicates failed (RPD 71%)").
 */
function failureStatements(keys, cells, { symbol }) {
  if (!keys.length) return "";
  const said = [];
  const digest = keys.filter((k) => k === "lrb" || k === "digestLfb");
  const instrument = keys.filter((k) => ["ccvCalib", "ccvBatch", "instLfb", "interference", "icv", "ipcBlank"].includes(k));
  const name = { ipcBlank: "IPC Blank", ccvCalib: "CCV5 after calibration", ccvBatch: "CCV5 after batch", instLfb: "Instrument LFB", interference: "Interference check", icv: "Instrument ICV", lrb: "Digest LRB", digestLfb: "Digest LFB" };
  if (instrument.length) said.push(`${instrument.map((k) => `${name[k]} failed`).join(", ")}, rerun the samples for ${symbol}`);
  if (digest.length) said.push(`${digest.map((k) => `${name[k]} failed`).join(", ")}, redigest and rerun for ${symbol}`);
  if (keys.includes("duplicate")) {
    const rpd = cells.duplicate.value;
    said.push(`Duplicates failed${typeof rpd === "number" ? ` (RPD ${Math.round(rpd)}%)` : ""}`);
  }
  if (keys.includes("lfmSpike")) said.push("LFM spike failed");
  return said.join("; ");
}

/**
 * The SUMMARY TABLE of one scored batch: the 53 elements' preferred lines, each check's value
 * (the first block) and verdict (the second block), and the comments the "Possible Comment
 * Conditions" give for its failures.
 *
 * @param {{ checks }} scored scorePlannedBatch() result
 * @param {object} options
 * @param {"water"|"solid"|"dilution"} options.material
 * @param {object} options.criteria
 * @param {Array<{label,key,detectionLimit}>} options.analytes
 */
export function qcSummaryTable(scored, { material, template = null, sampleLabel = null, criteria, analytes: given, solid: solidOptions = null }) {
  const analytes = withReportableLimits(given);
  const solid = material === "solid";
  const byCheck = new Map(scored.checks.map((check) => [check.key, new Map(check.results.map((r) => [r.key, r]))]));
  const rlByKey = new Map(analytes.map((a) => [a.key, a.detectionLimit]));
  const reported = new Set((template && REPORTED_METALS[template]) || REPORTED_METALS[solid ? "solid" : "water"]);
  const rpdLimit = solid ? (Number.isFinite(solidOptions?.rpdLimit) ? solidOptions.rpdLimit : SOLID_RPD_LIMIT) : criteria.ranges.rpd[1];

  const rows = QC_SUMMARY_ELEMENTS.map(([element, unit, line]) => {
    const key = normalizeAnalyteLabel(line);
    const result = (check) => byCheck.get(check)?.get(key) ?? null;
    const cells = {};
    const recoveryCell = (check, range) => {
      const r = result(check);
      if (!r) return { value: null, verdict: "" };
      const value = r.metric ?? (r.unit && r.unit !== "%recovery" ? r.unit : null);
      if (check === "interference" && r.icMetal) return { value, verdict: "IC Metal" };
      if (value == null) return { value: r.reportable ?? null, verdict: "FAIL", note: "no number to score — check the reading" };
      return { value, verdict: inRange(r.metric, range) ? "PASS" : "FAIL" };
    };
    const blankCell = (check) => {
      const r = result(check);
      return r ? { value: r.status, verdict: r.status } : { value: null, verdict: "" };
    };
    cells.ipcBlank = blankCell("ipcBlank");
    cells.ccvCalib = recoveryCell("ccvCalib", criteria.ranges.ccv);
    cells.ccvBatch = recoveryCell("ccvBatch", criteria.ranges.ccv);
    cells.lrb = blankCell("lrb");
    cells.digestLfb = recoveryCell("digestLfb", criteria.ranges.lfb);
    const dup = result("duplicate");
    if (!dup) cells.duplicate = { value: null, verdict: "" };
    else if (dup.unit === "Both <RL") cells.duplicate = { value: "PASS, Both <RL", verdict: "PASS, Both <RL" };
    else if (dup.metric == null) cells.duplicate = { value: dup.unit, verdict: "CHECK DUP" };
    else cells.duplicate = { value: dup.metric, verdict: dup.metric > rpdLimit ? "FAIL" : "PASS" };
    cells.lfmSpike = recoveryCell("lfmSpike", criteria.ranges.lfm);
    cells.instLfb = recoveryCell("instLfb", criteria.ranges.lfb);
    cells.interference = recoveryCell("interference", criteria.ranges.interference);
    cells.icv = recoveryCell("icv", criteria.ranges.icv);
    const lrb = result("lrb");
    cells.lrbMatrix = { value: lrb ? lrb.matrixVerdict ?? "N.A." : null, verdict: lrb ? lrb.matrixVerdict ?? "N.A." : "" };
    cells.lrbRl = { value: lrb ? lrb.rlVerdict ?? "N.A." : null, verdict: lrb ? lrb.rlVerdict ?? "N.A." : "" };

    // ── the comments ──
    const comments = [];
    const rl = rlByKey.get(key);
    const failed = (k) => cells[k].verdict === "FAIL";
    // A recovery that rounds (to a whole percent) onto its limit passes, one decimal fewer.
    const rounded = new Set();
    for (const [check, range] of RECOVERY_RANGES(criteria)) {
      const value = cells[check].value;
      if (!reported.has(element) || !failed(check) || typeof value !== "number") continue;
      const whole = Math.round(value);
      if (whole < range[0] || whole > range[1]) continue;
      rounded.add(check);
      const label = SUMMARY_COLUMNS.find((c) => c.key === check)?.label ?? check;
      comments.push({ ...CONDITION.r, text: CONDITION.r.text.replace("{check}", ROUNDED_NAME[check] ?? label).replace("{limit}", String(whole)) });
    }
    if (failed("ipcBlank")) {
      const ipc = result("ipcBlank");
      if (typeof rl === "number" && typeof ipc?.calcValue === "number" && ipc.calcValue < 2.2 * rl) comments.push(CONDITION.f);
    }
    if (failed("lrb")) {
      if (lrb?.matrixVerdict?.startsWith("<")) comments.push(CONDITION.c);
      else if (lrb?.rlVerdict?.startsWith("<")) comments.push(CONDITION.d);
    }
    let uncertainty = null;
    // The uncertainty reading is the app's, not one of the workbook's conditions: it explains a
    // failed duplicate in the app and on the uncertainty check sheet, but stays out of the
    // Comments column, which carries the lab's own conditions (a–f) only.
    const notes = [];
    if (failed("duplicate") && dup?.triplicate?.pass) {
      // The analysts' own: "A05 and A07 are good (Pass)" — the sample and its triplicate agree.
      const at = (label) => parsePosition(label)?.letter + String(parsePosition(label)?.position ?? "").padStart(2, "0");
      comments.push({ ...CONDITION.t, text: CONDITION.t.text.replace("{sample}", at(sampleLabel ?? "")).replace("{triplicate}", at(dup.triplicate.label)) });
    } else if (failed("duplicate") && dup?.pair) {
      const [r1, r2] = dup.pair;
      const dupRl = dup.rl;
      if (typeof dupRl === "number" && Math.abs(r1 - r2) <= 2.2 * dupRl) comments.push(CONDITION.e);
      if (dup.uncertainty?.pass) notes.push(CONDITION.u);
    }
    if (dup?.uncertainty) uncertainty = dup.uncertainty;
    const spike = result("lfmSpike");
    if (spike?.spikeBelowMatrix) comments.push(CONDITION.b);
    else if (failed("lfmSpike")) {
      const ipcsGood = ["ccvCalib", "ccvBatch", "instLfb", "icv"].every((k) => cells[k].verdict === "PASS" || cells[k].verdict === "");
      if (ipcsGood) comments.push(CONDITION.a);
    }

    const verdicts = SUMMARY_COLUMNS.map((c) => cells[c.key].verdict).filter(Boolean);
    const failures = SUMMARY_COLUMNS.filter((c) => cells[c.key].verdict === "FAIL").map((c) => c.key);
    // A failure is explained when a comment covers it.
    const explains = { ipcBlank: ["f"], lrb: ["c", "d"], duplicate: ["e", "u", "t"], lfmSpike: ["a", "b"] };
    const codes = new Set([...comments, ...notes].map((c) => c.code));
    // An interference check that fails is the matrix of the check itself: the analysts accept it
    // without a comment, so it never leaves a row to check.
    const unexplained = failures.filter((k) => k !== "interference" && !rounded.has(k) && !(explains[k] ?? []).some((code) => codes.has(code)));
    // A reported element's failures that nothing explains are stated, as the analysts do.
    // (Not the interference check: its failures are the matrix the check is made of, and the
    // analysts leave them be.)
    if (reported.has(element)) {
      const symbol = String(line).split(/\s+/)[0];
      const stated = failureStatements(unexplained, cells, { element, symbol });
      if (stated) comments.push({ ...CONDITION.x, text: stated });
    }
    // A comment the lab's working copy of the template carries whatever the run (Silicon's,
    // on every water workbook since January 2026) stands in for the conditions it states.
    const standing = STANDING_COMMENTS[template ?? (solid ? "solid" : "water")]?.[element];
    if (standing) {
      const covered = new Set(standing.codes);
      const kept = comments.filter((c) => !covered.has(c.code));
      comments.length = 0;
      comments.push({ code: "s", legend: "The template's standing comment", text: standing.text }, ...kept);
    }
    return {
      element,
      unit,
      line,
      key,
      reported: reported.has(element),
      cells,
      comments,
      comment: comments.map((c) => c.text).join("; "),
      notes,
      note: notes.map((c) => c.text).join("; "),
      uncertainty,
      failures,
      unexplained,
      status: !verdicts.length ? "n/a" : !failures.length ? "PASS" : unexplained.length ? "FAIL" : "PASS*",
    };
  });
  return { columns: SUMMARY_COLUMNS, rows, conditions: COMMENT_CONDITIONS };
}

const ROLE_NAME = WORKBOOK_ROLE_LABELS.water;

/** A planned batch with the analyst's choices of solution in place of the plan's. */
function withRoleChoices(batch, chosen, runs, spikeDefaults = DEFAULT_SOLID_SPIKE) {
  const roles = { ...batch.roles };
  const notes = [...batch.notes];
  const changed = [];
  for (const [role, index] of Object.entries(chosen)) {
    if (!PLAN_ROLES.includes(role)) continue;
    if (index === null) roles[role] = null;
    else if (Number.isInteger(index) && runs[index]) roles[role] = index;
    else continue;
    changed.push(role);
    notes.push(`${ROLE_NAME[role] ?? role}: ${index === null ? "left empty" : runs[index].label} — the analyst's choice.`);
  }
  const solid = batch.material === "solid" ? solidSetup(runs, roles, { ...spikeDefaults, ...(batch.solid ?? {}) }) : batch.solid;
  return { ...batch, roles, notes, solid, chosenRoles: changed };
}

/**
 * A copy of a planned batch on another template — a soil batch read as water, or a water batch
 * as a soil digest — scored as its own batch. A soil copy takes its duplicate as the LFM
 * background and its spike set-up from its rows, as the solids template does.
 */
function copyBatch(source, { id, material }, runs, spikeDefaults) {
  const template = material === "solid" ? (source.template === "canfor" ? "canfor" : "solid") : "water";
  const roles = { ...source.roles };
  if (material === "solid") roles.lfmBackground = roles.duplicate;
  const kind = material === "solid" ? "soil digest" : "water";
  return {
    ...source,
    id,
    copyOf: source.id,
    label: `${source.label} · as ${kind}`,
    material,
    template,
    dilutionOf: null,
    roles,
    solid: material === "solid" ? solidSetup(runs, roles, spikeDefaults) : null,
    notes: [...source.notes, `A copy of ${source.label}, scored as ${kind} on the ${template} template.`],
  };
}

/**
 * The solutions that could fill a QC row: the run's instrument checks of that kind for an
 * instrument row, any solution with readings (calibration standards and rinses aside) for the
 * rest. Run indices, in run order.
 */
export function qcRoleCandidates(extract, role) {
  const runs = extract.runs;
  const of = {
    ipcBlank: (run) => IPC_BLANK.test(run.label),
    ccvCalib: (run) => CCV_ANY.test(run.label),
    ccvBatch: (run) => CCV_ANY.test(run.label),
    instLfb: isInstLfb,
    interference: isInterference,
    icv: isIcv,
  }[role];
  const sampleLike = (run) => !/^(blank|standard\s*\d+|rinse|no run)$/i.test(String(run.label).trim()) && !CCV_ANY.test(run.label);
  return runs.map((run, i) => (hasData(run) && (of ? of(run) : sampleLike(run)) ? i : -1)).filter((i) => i >= 0);
}

/**
 * Plan and score every batch of a run.
 * @param {object} options
 * @param {Array} options.analytes the QC template's lines (and RLs, where it has them)
 * @param {object} options.criteria acceptance criteria
 * @param {{ k?: number, lines?: Array }} [options.uncertainty] the lab's edit of the uncertainty budget
 * @param {{ spike?: object, rpdLimit?: number }} [options.solid] the lab's edit of the solids set-up
 * @param {Record<string, Record<string, number|null>>} [options.roles] the analyst's choice of
 *   solution (a run index, or null to leave the row empty) for a batch's rows, by batch id
 * @param {Array<{ from: string, id: string, material: "water"|"solid" }>} [options.copies] copies
 *   of a batch to score on another template (ids of the analyst's choosing)
 * @returns {{ batches: Array<batch & { checks, summary, table }> }}
 */
export function planQcRun(extract, { analytes, criteria, uncertainty = null, solid = null, roles = null, copies = null }) {
  const spikeDefaults = { ...DEFAULT_SOLID_SPIKE, ...(solid?.spike || {}) };
  const planned = planQcBatches(extract, { solid });
  // The analyst's copies of a batch on another template, each after the batch it copies.
  for (const copy of copies ?? []) {
    const at = planned.findIndex((entry) => entry.id === copy.from);
    if (at < 0 || planned.some((entry) => entry.id === copy.id) || !["water", "solid"].includes(copy.material)) continue;
    let end = at + 1;
    while (end < planned.length && planned[end].copyOf === copy.from) end += 1;
    planned.splice(end, 0, copyBatch(planned[at], copy, extract.runs, spikeDefaults));
  }
  const batches = planned.map((plannedBatch) => {
    // The analyst's own choice of solution for a row (by batch id) goes over the plan's.
    const chosen = roles?.[plannedBatch.id] ?? null;
    const batch = chosen ? withRoleChoices(plannedBatch, chosen, extract.runs, spikeDefaults) : plannedBatch;
    const scored = scorePlannedBatch(batch, extract, { analytes, criteria, uncertainty, solid });
    const table = qcSummaryTable(scored, {
      material: batch.material,
      template: batch.template,
      sampleLabel: batch.roles.sample != null ? extract.runs[batch.roles.sample].label : null,
      criteria,
      analytes,
      solid,
    });
    const rolesOut = Object.fromEntries(
      PLAN_ROLES.map((role) => {
        const index = batch.roles[role];
        return [role, index == null ? null : { run: index, label: extract.runs[index].label }];
      }),
    );
    return {
      ...batch,
      roleRuns: rolesOut,
      sampleLabels: batch.samples.map((i) => extract.runs[i].label),
      spikeAmounts: batch.material === "solid" ? solidSpikeAmounts(batch.solid) : null,
      checks: scored.checks,
      summary: scored.summary,
      band: scored.band,
      table,
    };
  });
  return { batches, templates: QC_TEMPLATES };
}
