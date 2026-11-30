import { describe, expect, it } from "vitest";
import { duplicateUncertainty, expandedUncertainty, uncertaintyConstants, uncertaintyLines } from "../scripts/lib/uncertainty.mjs";

describe("ICP-OES liquids measurement uncertainty", () => {
  it("reproduces the lab's worked example (2026NALS02609 Batch A, B 249.772 nm)", () => {
    const b = uncertaintyConstants("B 249.772 nm");
    expect(b.s0).toBeCloseTo(0.0008182137154866852, 15);
    expect(b.theta).toBeCloseTo(0.07146409956618473, 15);
    expect(expandedUncertainty(0.0052, b)).toBeCloseTo(0.0017972981301223776, 15);
    expect(expandedUncertainty(0.0068, b)).toBeCloseTo(0.0019032885211128822, 15);

    const pair = duplicateUncertainty(0.0052, 0.0068, "B 249.772 nm");
    expect(pair.sample.upper).toBeCloseTo(0.006997298130122377, 15);
    expect(pair.sample.lower).toBeCloseTo(0.0034027018698776224, 15);
    expect(pair.duplicate.upper).toBeCloseTo(0.008703288521112882, 15);
    expect(pair.duplicate.lower).toBeCloseTo(0.004896711478887117, 15);
    // "Because Uncertainty at k=2 falls within both sets, they can be considered passed"
    expect(pair.pass).toBe(true);
    expect(pair.mutual).toBe(true);
  });

  it("matches the Final Results summary at c = 1 mg/L (θ dominates)", () => {
    // Final Results - Summary F6/F8 (Al 396.152): u = √(s0² + θ²)
    const al = uncertaintyConstants("Al 396.152 nm");
    expect(expandedUncertainty(1, al)).toBeCloseTo(0.3301931521998568, 12);
  });

  it("fails a pair whose intervals do not meet", () => {
    const pair = duplicateUncertainty(0.01, 0.1, "B 249.772 nm");
    expect(pair.overlap).toBe(false);
    expect(pair.pass).toBe(false);
  });

  it("has no constants for the internal-standard lines", () => {
    expect(uncertaintyConstants("Y 371.029 nm")).toBeNull();
    expect(duplicateUncertainty(1, 1, "Y 371.029 nm")).toBeNull();
    expect(uncertaintyLines()).toHaveLength(103);
  });
});

describe("the lab's edit of the uncertainty budget", () => {
  it("takes edited constants for a line and keeps the workbook's for the rest", async () => {
    const { uncertaintyTable } = await import("../scripts/lib/uncertainty.mjs");
    const table = uncertaintyTable([{ line: "B 249.772 nm", s0: 0.001, theta: 0.1 }]);
    expect(expandedUncertainty(0.01, uncertaintyConstants("B 249.772 nm", table))).toBeCloseTo(2 * Math.sqrt(0.001 ** 2 + 0.001 ** 2), 12);
    expect(uncertaintyConstants("Al 396.152 nm", table).s0).toBeCloseTo(0.0023190004652640195, 15);
    expect(duplicateUncertainty(0.0052, 0.0068, "B 249.772 nm", 3, table).sample.U).toBeCloseTo(3 * Math.sqrt(0.001 ** 2 + (0.1 * 0.0052) ** 2), 12);
  });
});

describe("the long-term method blank and the check sheet", () => {
  it("adds MBlk_LT outside the root, as the workbook's Equations 1 and 2 do", async () => {
    const { standardUncertainty } = await import("../scripts/lib/uncertainty.mjs");
    const b = { ...uncertaintyConstants("B 249.772 nm"), blankMean: 0.001 };
    expect(expandedUncertainty(0.0052, b)).toBeCloseTo(0.0017972981301223776 + 0.001, 15);
    expect(standardUncertainty(0.0052, b)).toBeCloseTo(0.0017972981301223776 / 2 + 0.001, 15);
  });
  it("fills the lab's check sheet for a pair", async () => {
    const { uncertaintyCheckEdits } = await import("../scripts/lib/uncertainty.mjs");
    const edits = uncertaintyCheckEdits(duplicateUncertainty(0.0052, 0.0068, "B 249.772 nm"), { sample: "A03", duplicate: "A04" }).Sheet1;
    const at = (ref) => edits.find((e) => e.ref === ref)?.value;
    expect(at("B24")).toBe("B 249.772 nm");
    expect(at("B33")).toBe(0.0052);
    expect(at("A37")).toBe("U(c) for A04");
    expect(at("A44")).toMatch(/^Because Uncertainty at k=2 falls within both sets/);
  });
});
