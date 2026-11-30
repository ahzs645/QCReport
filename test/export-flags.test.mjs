import { describe, expect, it } from "vitest";
import { buildContract, exportFlag, markQcFailures } from "../scripts/lib/raw-parsers/icpoes-esws.mjs";

describe("ICP Expert's export flags, decided from the .esws", () => {
  it("writes o over range, Q a failed QC check, u a replicate under range — in that order", () => {
    expect(exportFlag({ over: true, under: true })).toBe("o");
    expect(exportFlag({ qcFail: true, under: true })).toBe("Q");
    expect(exportFlag({ under: true })).toBe("u");
    expect(exportFlag({})).toBe("");
    expect(exportFlag({ uncal: true, under: true })).toBe("");
  });

  it("marks a QC check outside its line's method limits", () => {
    const extract = {
      analytes: [],
      runs: [{ label: "CCV 500ppb", measurements: { "v 309.310 nm": { unadjusted: 0.5826 }, "v 292.401 nm": { unadjusted: 0.5 } } }],
    };
    const limits = new Map([
      ["v 309.310 nm", { definedConc: 0.5, lowerLimit: 90, upperLimit: 110, active: true }],
      ["v 292.401 nm", { definedConc: 0.5, lowerLimit: 90, upperLimit: 110, active: true }],
    ]);
    markQcFailures(extract, new Map([["CCV 500ppb", { byAnalyte: limits }]]));
    expect(extract.runs[0].measurements["v 309.310 nm"].qcFail).toBe(true);
    expect(extract.runs[0].measurements["v 292.401 nm"].qcFail).toBe(false);
    const contract = buildContract(extract, "unadjusted");
    expect(contract.rows[0].values["v 309.310 nm"]).toBe("0.5826 Q");
    expect(contract.rows[0].values["v 292.401 nm"]).toBe(0.5);
  });
});
