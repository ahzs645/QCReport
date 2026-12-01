import { describe, expect, it } from "vitest";
import { DEFAULT_QC_CRITERIA } from "../scripts/lib/qc-engine.mjs";
import { planQcBatches, planQcRun, solidSpikeAmounts, withReportableLimits } from "../scripts/lib/qc-plan.mjs";
import { diagnoseAnalyte } from "../scripts/lib/qc-diagnostics.mjs";

// Two lines are enough to exercise every rule: Al (the IC interferent) and V.
const AL = "al 396.152 nm";
const V = "v 292.401 nm";
const analytes = withReportableLimits([
  { label: "Al 396.152 nm", key: AL },
  { label: "V 292.401 nm", key: V },
]);

/** One solution of the run: label, then per-line unadjusted readings (dilution/weight/volume applied for adjusted). */
function run(label, readings = {}, { solType = 1, weight = 1, volume = 1, dilution = 1, over = [] } = {}) {
  const factor = dilution * (volume / weight);
  const measurements = {};
  for (const [key, unadjusted] of Object.entries(readings)) {
    measurements[key] = { unadjusted, adjusted: unadjusted * factor, intensity: unadjusted * 1000, over: over.includes(key) };
  }
  return { label, solType, weight, volume, dilution, dilutionFactor: dilution, measurements };
}
const both = (al, v) => ({ [AL]: al, [V]: v });
const calibration = () => [run("Blank", both(0, 0), { solType: 2 }), run("Standard 1", both(1, 1), { solType: 3 }), run("Standard 2", both(5, 5), { solType: 3 })];
const instrument = () => [
  run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
  run("IPC Blank", both(0.001, 0.0001)),
  run("ICV LVL 5 Oct 01/26", both(0.5, 0.49)),
  run("Lab Fortified Blank 1ppm Sep 15/26  ICV", both(0.1, 0.098), { dilution: 10 }),
  run("Interference Check  1ppm Sep 15/26  ICV", both(27.4, 0.1), { dilution: 10, over: [AL] }),
];

function waterRun() {
  return {
    analytes: [],
    runs: [
      ...calibration(),
      ...instrument(),
      run("2026NALS02804 D01", both(0.001, 0.0005)),
      run("2026NALS02804 D02", both(0.1, 0.1), { dilution: 10 }),
      run("2026NALS02804 D03", both(0.2, 0.004)),
      run("2026NALS02804 D04", both(0.21, 0.0055)),
      run("2026NALS02804 D03 - Dil. 10X", both(0.02, 0.0004), { dilution: 10 }),
      run("2026NALS02804 D05", both(0.12, 0.1), { dilution: 10 }),
      run("2026NALS02804 D06", both(0.3, 0.01)),
      run("NALS Blank", both(0, 0)),
      run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
    ],
  };
}

describe("planning the QC from the run's sequence", () => {
  it("assigns a water batch's roles by position, the background at the spike's dilution", () => {
    const [batch] = planQcBatches(waterRun());
    expect(batch.material).toBe("water");
    expect(batch.template).toBe("water");
    const label = (role) => waterRun().runs[batch.roles[role]]?.label;
    expect(label("lrb")).toBe("2026NALS02804 D01");
    expect(label("digestLfb")).toBe("2026NALS02804 D02");
    expect(label("sample")).toBe("2026NALS02804 D03");
    expect(label("duplicate")).toBe("2026NALS02804 D04");
    expect(label("lfmBackground")).toBe("2026NALS02804 D03 - Dil. 10X");
    expect(label("lfmSpike")).toBe("2026NALS02804 D05");
    expect(label("ipcBlank")).toBe("IPC Blank");
    expect(batch.roles.ccvCalib).toBe(3);
    expect(batch.roles.ccvBatch).toBe(waterRun().runs.length - 1);
    expect(label("interference")).toMatch(/^Interference Check/);
    expect(label("instLfb")).toMatch(/^Lab Fortified Blank/);
    expect(label("icv")).toMatch(/^ICV LVL 5/);
    expect(batch.samples.map((i) => waterRun().runs[i].label)).toEqual(["2026NALS02804 D06"]);
  });

  it("reads a digest by mass as a solid batch, with the template's spike set-up", () => {
    const s = { weight: 0.22545, volume: 15, dilution: 10 };
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        ...instrument(),
        run("2026NALS02965 A01", both(0.001, 0), { weight: 1.5, volume: 15, dilution: 10 }),
        run("2026NALS02965 A02", both(0.1, 0.1), { weight: 0.15, volume: 15, dilution: 10 }),
        run("2026NALS02965 A03", both(25.8, 0.05), { ...s, over: [AL] }),
        run("2026NALS02965 A03 - Dil. 100X", both(2.6, 0.005), { ...s, dilution: 100 }),
        run("2026NALS02965 A04", both(25.7, 0.05), s),
        run("2026NALS02965 A05", both(29.9, 0.2), s),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const plan = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA });
    const [batch] = plan.batches;
    expect(batch.material).toBe("solid");
    expect(batch.template).toBe("solid");
    expect(extract.runs[batch.roles.lfmBackground].label).toBe("2026NALS02965 A04");
    expect(batch.solid).toMatchObject({ tubeVolume: 15, sampleAmount: 0.22545, spikeVolume: 0.15, stock: 100 });
    // CODES B61: ((15 / 0.22545) / (15 / 0.15)) × 100
    expect(batch.spikeAmounts.lfm).toBeCloseTo(66.53359946773121, 9);
    expect(batch.spikeAmounts.lfb).toBeCloseTo(0.1, 12);

    // The over-range sample reading is answered by its 100X dilution.
    const sample = batch.checks.find((c) => c.key === "duplicate").results.find((r) => r.key === AL);
    expect(sample.pair[0]).toBeCloseTo(2.6 * 100 * (15 / 0.22545), 3);
    // Al's background (17 000 mg/kg) swamps a 66.5 mg/kg spike: "Spike < 30% of Sample Matrix".
    const al = batch.table.rows.find((r) => r.element === "Aluminum");
    expect(al.cells.lfmSpike.value).toBe("Spike < 30% of Sample Matrix");
    expect(al.cells.lfmSpike.verdict).toBe("FAIL");
    expect(al.comment).toBe("Spike < 30% of Sample Matrix");
    expect(al.cells.interference.verdict).toBe("IC Metal");
    expect(al.status).toBe("PASS*");
    // Solids carry no uncertainty budget.
    expect(al.uncertainty).toBeNull();
  });

  it("checks a block of dilutions on the UNBC water, leaving the digest rows empty", () => {
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
        run("IPC Blank", both(0.001, 0.0001)),
        run("2026NALS02965 A06 - Dil. 100X", both(1, 0.01), { weight: 0.21, volume: 15, dilution: 100 }),
        run("UNBC Water Jul 8/26 - Dil. 10X", both(0.02, 0.0004), { dilution: 10 }),
        run("UNBC Water Jul 8/26 duplicate - Dil. 10X", both(0.021, 0.0004), { dilution: 10 }),
        run("UNBC Water Jul 8/26 spiked 1ppm Sep 15/26 ICV", both(0.12, 0.1), { dilution: 10 }),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const [batch] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    expect(batch.material).toBe("dilution");
    expect(batch.template).toBe("water");
    expect(batch.dilutionOf).toBe("solid");
    expect(batch.roles.lrb).toBeNull();
    expect(batch.roles.digestLfb).toBeNull();
    expect(batch.roleRuns.sample.label).toBe("UNBC Water Jul 8/26 - Dil. 10X");
    expect(batch.roleRuns.duplicate.label).toBe("UNBC Water Jul 8/26 duplicate - Dil. 10X");
    expect(batch.roleRuns.lfmBackground.label).toBe("UNBC Water Jul 8/26 duplicate - Dil. 10X");
    expect(batch.roleRuns.lfmSpike.label).toMatch(/spiked/);
    const v = batch.table.rows.find((r) => r.element === "Vanadium");
    expect(v.cells.lrb.verdict).toBe("");
    expect(v.cells.digestLfb.verdict).toBe("");
    expect(v.cells.lfmSpike.verdict).toBe("PASS");
  });
});

describe("the summary table's comments", () => {
  it("explains a failed water duplicate by the 2.2X RL rule and its measurement uncertainty", () => {
    const plan = planQcRun(waterRun(), { analytes, criteria: DEFAULT_QC_CRITERIA });
    const v = plan.batches[0].table.rows.find((r) => r.element === "Vanadium");
    // 0.004 vs 0.0055: RPD 31.6 % > 20 %, a difference of 0.0015 ≤ 2.2 × 0.0008
    expect(v.cells.duplicate.verdict).toBe("FAIL");
    expect(v.uncertainty.sample.c).toBeCloseTo(0.004, 12);
    expect(v.uncertainty.duplicate.c).toBeCloseTo(0.0055, 12);
    expect(v.comments.map((c) => c.code)).toEqual(["e"]);
    expect(v.comment).toBe("Duplicates within 2.2X RL");
    expect(v.note).toBe("Duplicate within uncertainty U(c), k=2");
    expect(v.status).toBe("PASS*");
  });

  it("flags a failed digest blank under 10% of the matrix as condition c", () => {
    const extract = waterRun();
    extract.runs[8] = run("2026NALS02804 D01", both(0.015, 0.0005));
    const plan = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA });
    const al = plan.batches[0].table.rows.find((r) => r.element === "Aluminum");
    expect(al.cells.lrb.verdict).toBe("FAIL");
    expect(al.cells.lrbMatrix.verdict).toBe("<10% Matrix");
    expect(al.cells.lrbRl.verdict).toBe("<2.2X RL");
    expect(al.comment).toBe("Digest LRB <10% Matrix (Pass)");
  });

  it("says the IPCs are good when only the spike fails", () => {
    const extract = waterRun();
    extract.runs[13] = run("2026NALS02804 D05", both(0.12, 0.05), { dilution: 10 });
    const v = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches[0].table.rows.find((r) => r.element === "Vanadium");
    expect(v.cells.lfmSpike.verdict).toBe("FAIL");
    expect(v.comments.map((c) => c.code)).toContain("a");
    expect(v.comment).toMatch(/IPCs are good, spike must be matrix related \(SOP 8\.1\.1\.3\)$/);
  });
});

describe("dropping calibration replicates", () => {
  it("fits a standard at the intensity the host passes for its kept replicates", () => {
    const extract = { analytes: [{ key: V, rawLabel: "V 292.401 nm", element: "V", wavelength: 292.401 }], runs: [...calibration(), run("S", both(1, 2))] };
    const defined = { concFor: (label) => ({ "Standard 1": 1, "Standard 2": 5 })[label] };
    const base = diagnoseAnalyte(extract, V, { defined });
    const edited = diagnoseAnalyte(extract, V, { defined, standardIntensities: { 2: 6000 } });
    const point = edited.blocks[0].standards.find((p) => p.row === 2);
    expect(point.intensity).toBe(6000);
    expect(point.measuredIntensity).toBe(5000);
    expect(point.replicatesEdited).toBe(true);
    expect(edited.blocks[0].fit.slope).not.toBeCloseTo(base.blocks[0].fit.slope, 3);
  });
});

it("solid spike amounts follow CODES B61/B62", () => {
  expect(solidSpikeAmounts({ tubeVolume: 15, stock: 100, stockHg: 10000, spikeVolume: 0.15, sampleAmount: 0.22545 }).lfmHg).toBeCloseTo(6653.359946773121, 6);
});

describe("the solids QC workbook", () => {
  it("writes the header, spike set-up, band and comments as cell values", async () => {
    const { solidQcEdits, excelSerial } = await import("../scripts/lib/qc-solid-workbook.mjs");
    const batch = {
      letter: "A",
      sampleLabels: ["x", "y"],
      solid: { tubeVolume: 15, stock: 100, stockHg: 10000, spikeVolume: 0.15, sampleAmount: 0.22545 },
      band: { ipcBlank: { label: "IPC Blank", values: { "Ag 328.068 nm": 0.0005, "Al 396.152 nm": "27.4232 o" }, substituted: {} } },
      table: { rows: [{ comment: "" }, { comment: "Spike < 30% of Sample Matrix" }] },
    };
    const edits = solidQcEdits(batch, { analyst: "Leila", date: new Date("2026-10-09T00:00:00Z") });
    const at = (sheet, ref) => edits[sheet].find((c) => c.ref === ref)?.value;
    expect(at("BATCH", "B6")).toBe("Leila");
    expect(at("BATCH", "B9")).toBe(excelSerial(new Date("2026-10-09T00:00:00Z")));
    expect(excelSerial(new Date("2026-10-09T00:00:00Z"))).toBe(46304);
    expect(at("BATCH", "B21")).toBe(0.22545);
    expect(at("BATCH", "B26")).toBe("IPC Blank");
    expect(at("BATCH", "C26")).toBe(0.0005);
    expect(at("BATCH", "E26")).toBe("27.4232 o");
    expect(at("BATCH", "B29")).toBeNull();
    expect(at("BATCH", "B14")).toBe(2);
    expect(at("SUMMARY TABLE", "P65")).toBe("Spike < 30% of Sample Matrix");
  });
});

describe("a batch whose labels name its QC rows", () => {
  it("follows the labels for the sample, duplicate and spike, and says so", () => {
    const pulp = { weight: 8.6, volume: 15, dilution: 10 };
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        ...instrument(),
        run("2026NALS02653 A01", both(0.001, 0), { weight: 1.5, volume: 15, dilution: 10 }),
        run("2026NALS02653 A02", both(0.1, 0.1), { weight: 0.15, volume: 15, dilution: 10 }),
        run("2026NALS02653 A03 (Filtered after digestion)", both(0.2, 0.01), pulp),
        run("2026NALS02653 A04 MB", both(0.001, 0), pulp),
        run("2026NALS02653 A05 Pulp 1", both(1, 0.02), pulp),
        run("2026NALS02653 A06 Pulp 1 dup", both(1.01, 0.021), pulp),
        run("2026NALS02653 A07 Pulp 1 trip", both(1.02, 0.02), pulp),
        run("2026NALS02653 A08 Pulp 1 MS", both(1.1, 0.12), pulp),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const [batch] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    expect(batch.roleRuns.sample.label).toBe("2026NALS02653 A05 Pulp 1");
    expect(batch.roleRuns.duplicate.label).toBe("2026NALS02653 A06 Pulp 1 dup");
    expect(batch.roleRuns.lfmSpike.label).toBe("2026NALS02653 A08 Pulp 1 MS");
    expect(batch.notes.join(" ")).toMatch(/labels name the duplicate/);
  });
});

describe("the analysts' own comments", () => {
  it("passes a recovery that rounds to its limit, and states a failure nothing explains", async () => {
    const { qcSummaryTable } = await import("../scripts/lib/qc-plan.mjs");
    const line = "Na 589.592 nm";
    const key = "na 589.592 nm";
    const checks = [
      { key: "icv", results: [{ key, metric: 105.48 }] },
      { key: "duplicate", results: [{ key, metric: 71.2, pair: [1, 2.1], rl: 0.01 }] },
    ];
    const table = qcSummaryTable({ checks }, { material: "water", criteria: DEFAULT_QC_CRITERIA, analytes: [{ label: line, key, detectionLimit: 0.01 }] });
    const sodium = table.rows.find((r) => r.element === "Sodium");
    expect(sodium.comment).toContain("Instrument ICV rounded to 105 (Pass). Results will be reported with one less decimal place");
    expect(sodium.comment).toContain("Duplicates failed (RPD 71%)");
    expect(sodium.unexplained).toEqual(["duplicate"]);
    expect(sodium.status).toBe("FAIL");
  });
});

describe("the analyst's choice of solution for a row", () => {
  it("re-scores the batch on the chosen ICV, and lists the run's ICVs to choose from", async () => {
    const { qcRoleCandidates } = await import("../scripts/lib/qc-plan.mjs");
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        ...instrument(),
        run("ICV LVL 5 later", both(0.45, 0.45)),
        run("2026NALS09999 A01", both(0.001, 0)),
        run("2026NALS09999 A02", both(0.1, 0.1)),
        run("2026NALS09999 A03", both(1, 0.02)),
        run("2026NALS09999 A04", both(1.01, 0.021)),
        run("2026NALS09999 A05", both(1.1, 0.12)),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const icvs = qcRoleCandidates(extract, "icv");
    expect(icvs.length).toBeGreaterThan(1);
    const later = extract.runs.findIndex((r) => r.label === "ICV LVL 5 later");
    expect(icvs).toContain(later);
    const [auto] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    const [mine] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA, roles: { [auto.id]: { icv: later } } }).batches;
    expect(mine.roleRuns.icv.label).toBe("ICV LVL 5 later");
    expect(mine.chosenRoles).toEqual(["icv"]);
    expect(mine.notes.join(" ")).toMatch(/the analyst's choice/);
    expect(qcRoleCandidates(extract, "duplicate")).toContain(extract.runs.findIndex((r) => r.label === "2026NALS09999 A04"));
  });
});

describe("a pulp-ash batch", () => {
  it("goes on the Canfor template, and a failed duplicate the triplicate answers passes", () => {
    const pulp = (weight) => ({ weight, volume: 15, dilution: 10 });
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        ...instrument(),
        run("2026NALS03024 A01 Digest Blank", both(0.001, 0), { weight: 1.5, volume: 15, dilution: 10 }),
        run("2026NALS03024 A02 LFB", both(0.1, 0.1), { weight: 0.15, volume: 15, dilution: 10 }),
        run("2026NALS03024 A04 Method Blank (Pulp)", both(0.001, 0), pulp(8)),
        run("2026NALS03024 A05 Pulp 1", both(1, 2), pulp(8)),
        run("2026NALS03024 A06 Pulp 1 dup", both(1.01, 3.5), pulp(7.5)),
        run("2026NALS03024 A07 Pulp 1 trip", both(1.02, 2.05), pulp(8.4)),
        run("2026NALS03024 A08 Pulp 1 MS", both(1.1, 2.2), pulp(7.6)),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const [batch] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    expect(batch.template).toBe("canfor");
    expect(batch.material).toBe("solid");
    const vanadium = batch.table.rows.find((r) => r.element === "Vanadium");
    expect(vanadium.cells.duplicate.verdict).toBe("FAIL");
    expect(vanadium.comment).toMatch(/^A05 and A07 are good \(Pass\)/);
    expect(vanadium.unexplained).toEqual([]);
  });
});

describe("a copy of a batch on another template", () => {
  it("scores a water batch again as a soil digest, right after it", () => {
    const extract = {
      analytes: [],
      runs: [
        ...calibration(),
        ...instrument(),
        run("2026NALS09999 A01", both(0.001, 0)),
        run("2026NALS09999 A02", both(0.1, 0.1), { dilution: 10 }),
        run("2026NALS09999 A03", both(1, 0.02)),
        run("2026NALS09999 A04", both(1.01, 0.021)),
        run("2026NALS09999 A05", both(1.1, 0.12), { dilution: 10 }),
        run("CCV 500ppb", both(0.5, 0.5), { solType: 6 }),
      ],
    };
    const [water] = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    const { batches } = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA, copies: [{ from: water.id, id: "copy-1", material: "solid" }] });
    expect(batches.map((b) => b.id)).toEqual([water.id, "copy-1"]);
    const copy = batches[1];
    expect(copy.material).toBe("solid");
    expect(copy.template).toBe("solid");
    expect(copy.copyOf).toBe(water.id);
    expect(copy.roleRuns.lfmBackground.label).toBe("2026NALS09999 A04");
    expect(copy.solid).not.toBeNull();
    expect(copy.table.rows.length).toBe(water.table.rows.length);
    // The copy takes its own row choices.
    const again = planQcRun(extract, { analytes, criteria: DEFAULT_QC_CRITERIA, copies: [{ from: water.id, id: "copy-1", material: "solid" }], roles: { "copy-1": { lfmBackground: null } } });
    expect(again.batches[1].roleRuns.lfmBackground).toBeNull();
    expect(again.batches[0].roleRuns.lfmBackground).not.toBeNull();
  });
});

describe("solutions added from another worksheet", () => {
  it("are offered for a row but planned into no batch and open no calibration block", async () => {
    const { addRuns } = await import("../scripts/lib/run-merge.mjs");
    const { qcRoleCandidates } = await import("../scripts/lib/qc-plan.mjs");
    const { calibrationBlocks } = await import("../scripts/lib/qc-diagnostics.mjs");
    const base = {
      analytes: [{ key: AL }, { key: V }],
      runs: [
        ...calibration(),
        ...instrument(),
        run("2026NALS09999 A01", both(0.001, 0)),
        run("2026NALS09999 A02", both(0.1, 0.1), { dilution: 10 }),
        run("2026NALS09999 A03", both(1, 0.02)),
        run("2026NALS09999 A04", both(1.01, 0.021)),
        run("2026NALS09999 A05", both(1.1, 0.12), { dilution: 10 }),
      ],
    };
    const other = { analytes: [{ key: AL }, { key: V }, { key: "zz 1.000 nm", rawLabel: "Zz 1.000 nm" }], runs: [...calibration(), run("2026NALS09999 A02", both(0.098, 0.099), { dilution: 10 })] };
    const merged = addRuns(base, other, [other.runs.length - 1, 0], { source: "Oct_27.esws" });
    expect(merged.runs).toHaveLength(base.runs.length + 2);
    const added = merged.runs.slice(base.runs.length);
    expect(added.every((r) => r.imported && r.source === "Oct_27.esws")).toBe(true);
    expect(merged.added[0].missingLines).toEqual(["Zz 1.000 nm"]);
    expect(calibrationBlocks(merged.runs)).toHaveLength(calibrationBlocks(base.runs).length);
    const plain = planQcRun(base, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    const withAdded = planQcRun(merged, { analytes, criteria: DEFAULT_QC_CRITERIA }).batches;
    expect(withAdded.map((b) => b.roleRuns.digestLfb?.run)).toEqual(plain.map((b) => b.roleRuns.digestLfb?.run));
    expect(qcRoleCandidates(merged, "digestLfb")).toContain(merged.runs.length - 1);
    const chosen = planQcRun(merged, { analytes, criteria: DEFAULT_QC_CRITERIA, roles: { [plain[0].id]: { digestLfb: merged.runs.length - 1 } } }).batches[0];
    expect(chosen.band.digestLfb.label).toBe("2026NALS09999 A02");
    expect(chosen.roleRuns.digestLfb.run).toBe(merged.runs.length - 1);
  });
});
