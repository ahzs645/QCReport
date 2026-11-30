// Measurement uncertainty for ICP-OES liquids (waters), as the lab's workbook
// NALS_ICPOESLiquids_MeasurementUncertainty_XL_20261015_Rev1 computes it (Step 6):
//
//   θ     = √(RSD_DUP² + RSD_LT² + RSD_OTHER²)            Equation 3 (per line, from the workbook)
//   u(c)  = √(s0² + (θ·c)²)                                Equation 1
//   U(c)  = k · u(c),  k = 2 (≈95 %)                       Equation 2
//
// c is the reported concentration (mg/L). The long-term method blank is insignificant on every
// line (Step 2), so there is no blank subtraction. The lab's own worked example
// (2026NALS02609 Batch A, B 249.772 nm: A03 = 0.0052 ± 0.0017973, A04 = 0.0068 ± 0.0019033) is
// held to these functions in test/uncertainty.test.mjs.
//
// How the lab uses it on a duplicate: when the RPD fails the 20 % limit at a low concentration,
// the pair still passes if each result's interval c ± U(c) contains the other result (each
// result lies within the other's expanded uncertainty), or — the weaker reading — if the two
// intervals overlap. Both are reported; `pass` is the overlap reading the lab's example used
// ("Because Uncertainty at k=2 falls within both sets, they can be considered passed").
//
// Waters only. The solids digests have no uncertainty budget.
//
// Pure.

import { ICPOES_LIQUIDS_UNCERTAINTY, UNCERTAINTY_SOURCE } from "./data/icpoes-liquids-uncertainty.mjs";
import { normalizeAnalyteLabel } from "./raw-parsers/normalize.mjs";

export { UNCERTAINTY_SOURCE };

/** Coverage factor for the expanded uncertainty (95 %). */
export const COVERAGE_FACTOR = 2;

const BY_KEY = new Map(
  ICPOES_LIQUIDS_UNCERTAINTY.map(([line, unit, s0, theta, rsdDup, rsdLt, rsdOther]) => [
    normalizeAnalyteLabel(line),
    Object.freeze({ line, unit, s0, theta, rsdDup, rsdLt, rsdOther, blankMean: 0 }),
  ]),
);

/**
 * A constants table from a list of lines — the lab's own edit of the budget (the presets) in
 * place of the workbook's. Lines left out of the list keep the workbook's constants.
 * @param {Array<{ line: string, s0: number, theta: number, rsdDup?: number, rsdLt?: number, rsdOther?: number, unit?: string }>} lines
 */
export function uncertaintyTable(lines) {
  const table = new Map(BY_KEY);
  for (const entry of lines || []) {
    if (!entry || typeof entry.line !== "string" || !Number.isFinite(entry.s0) || !Number.isFinite(entry.theta)) continue;
    const key = normalizeAnalyteLabel(entry.line);
    table.set(key, Object.freeze({ ...BY_KEY.get(key), blankMean: 0, rsdDup: null, rsdLt: null, rsdOther: null, unit: "mg/L", ...entry }));
  }
  return table;
}

/** The workbook's constants for one emission line ("B 249.772 nm"), or null where it has none. */
export function uncertaintyConstants(line, table = BY_KEY) {
  return table.get(normalizeAnalyteLabel(line)) ?? null;
}

/** Every line the workbook gives constants for. */
export function uncertaintyLines() {
  return [...BY_KEY.values()];
}

/** Standard uncertainty u(c) = √(s0² + (θ·c)²), or null without constants or a number. */
export function standardUncertainty(c, constants) {
  if (!constants || typeof c !== "number" || !Number.isFinite(c)) return null;
  return Math.sqrt(constants.s0 ** 2 + (constants.theta * c) ** 2);
}

/** Expanded uncertainty U(c) = k·u(c). */
export function expandedUncertainty(c, constants, k = COVERAGE_FACTOR) {
  const u = standardUncertainty(c, constants);
  return u == null ? null : k * u;
}

/** One result with its uncertainty: { c, u, U, lower, upper }. */
export function withUncertainty(c, constants, k = COVERAGE_FACTOR) {
  const u = standardUncertainty(c, constants);
  if (u == null) return null;
  const U = k * u;
  return { c, u, U, lower: c - U, upper: c + U };
}

/**
 * The uncertainty view of a sample/duplicate pair on one line.
 * @param {number} r1 sample result (mg/L)
 * @param {number} r2 duplicate result (mg/L)
 * @param {string} line emission line label
 * @param {number} [k] coverage factor
 * @param {Map} [table] uncertaintyTable() — the lab's edited constants
 * @returns {null | { line, constants, k, sample, duplicate, overlap, mutual, pass, formula }}
 */
export function duplicateUncertainty(r1, r2, line, k = COVERAGE_FACTOR, table = BY_KEY) {
  const constants = uncertaintyConstants(line, table);
  const sample = withUncertainty(r1, constants, k);
  const duplicate = withUncertainty(r2, constants, k);
  if (!constants || !sample || !duplicate) return null;
  // The intervals overlap: the two results are consistent within their expanded uncertainty.
  const overlap = sample.lower <= duplicate.upper && duplicate.lower <= sample.upper;
  // Stricter: each result falls inside the other's interval.
  const mutual = r2 >= sample.lower && r2 <= sample.upper && r1 >= duplicate.lower && r1 <= duplicate.upper;
  return {
    line: constants.line,
    constants,
    k,
    sample,
    duplicate,
    overlap,
    mutual,
    pass: overlap,
    formula: "U(c) = k·√(s0² + (θ·c)²)",
  };
}
