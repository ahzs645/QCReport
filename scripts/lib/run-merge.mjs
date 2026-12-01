// Solutions from a second ICP Expert worksheet, added to a run.
//
// A re-run on another day (a digest LFB repeated, a sample re-run at a dilution) lives in its own
// .esws. The analyst picks the solutions to bring across; they are appended to the run marked
// `imported` with the file they came from, their readings as that worksheet reported them. They
// open no calibration block of their own and are planned into no batch, but any QC row can take
// one (qcRoleCandidates) and a dilution re-run answers an over-range reading like any other.

/**
 * @param {{ analytes: Array<{ key }>, runs: Array }} base the run, extractEsws() output
 * @param {{ analytes: Array<{ key }>, runs: Array }} extra the other worksheet, extractEsws() output
 * @param {number[]} indices the other worksheet's solutions to add, by run index
 * @param {{ source: string }} options the other worksheet's name
 * @returns the run with the solutions appended, and `added` (with the lines the run has no column for)
 */
export function addRuns(base, extra, indices, { source }) {
  const keys = new Set(base.analytes.map((a) => a.key));
  const missingLines = extra.analytes.filter((a) => !keys.has(a.key)).map((a) => a.rawLabel ?? a.key);
  const picked = [...new Set(indices)].filter((i) => extra.runs[i]).sort((a, b) => a - b);
  const added = picked.map((i) => {
    const run = extra.runs[i];
    return {
      ...run,
      imported: true,
      source,
      sourceRow: i,
      measurements: Object.fromEntries(Object.entries(run.measurements ?? {}).filter(([key]) => keys.has(key))),
    };
  });
  return {
    ...base,
    runs: [...base.runs, ...added],
    added: [...(base.added ?? []), { source, count: added.length, missingLines }],
  };
}
