import { describe, expect, it } from "vitest";
import { digestDataBand, digestDataEdits, digestDataSheetFor } from "../scripts/lib/digest-data.mjs";

const AL = { key: "al 396.152 nm", rawLabel: "Al 396.152 nm", calMax: 11 };
const FE = { key: "fe 238.204 nm", rawLabel: "Fe 238.204 nm", calMax: 11 };
const Y360 = { key: "y 360.074 nm", rawLabel: "Y 360.074 nm", calMax: 11 };
const Y371 = { key: "y 371.029 nm", rawLabel: "Y 371.029 nm", calMax: 11 };

/** A solution of the run, readings unadjusted (the factor applied for adjusted). */
function run(label, readings, { weight = 1, volume = 1, dilution = 1, over = [], uncal = [] } = {}) {
  const factor = dilution * (volume / weight);
  const measurements = {};
  for (const [key, unadjusted] of Object.entries(readings)) measurements[key] = { unadjusted, adjusted: unadjusted * factor, over: over.includes(key) };
  for (const key of uncal) measurements[key] = { uncal: true };
  return { label, weight, volume, dilution, dilutionFactor: dilution, isDilution: / - Dil\./.test(label), measurements };
}

describe("the digest-data RESULTS workbook", () => {
  it("puts a sample on the sheet of its dilution", () => {
    expect(digestDataSheetFor({ weight: 0.21187, volume: 15, dilution: 10 })).toBe("SOLIDS 750X");
    expect(digestDataSheetFor({ weight: 0.15, volume: 15, dilution: 10 })).toBe("SOLIDS 1000X");
    expect(digestDataSheetFor({ weight: 1, volume: 1, dilution: 1 })).toBe("LIQUIDS NO DILUTION");
    expect(digestDataSheetFor({ weight: 1, volume: 1, dilution: 10 })).toBe("LIQUIDS 10X");
  });

  it("answers an over-range reading from the dilution, but not an implausible one nor an internal standard", () => {
    const soil = { weight: 0.2, volume: 15, dilution: 10 };
    const extract = {
      analytes: [AL, FE, Y360, Y371],
      runs: [
        run("2026NALS02965 A06", { [AL.key]: 20.2, [FE.key]: 30, [Y360.key]: 12 }, { ...soil, over: [AL.key, FE.key, Y360.key], uncal: [Y371.key] }),
        run("2026NALS02965 A06 - Dil. 100X", { [AL.key]: 2.09, [FE.key]: 0.0001, [Y360.key]: 1.1 }, { ...soil, dilution: 100, uncal: [Y371.key] }),
      ],
    };
    const [sheet] = digestDataBand(extract, [{ run: 0, name: "Uplands soil" }]);
    expect(sheet.sheet).toBe("SOLIDS 750X");
    expect(sheet.overflow).toEqual([]);
    const [row, rl] = sheet.rows;
    expect(row.name).toBe("Uplands soil");
    expect(row.id).toBe("2026NALS02965 A06");
    expect(row.values["Al 396.152 nm"]).toBeCloseTo(2.09 * 100 * 75, 4);
    expect(row.answered["Al 396.152 nm"]).toBe("2026NALS02965 A06 - Dil. 100X");
    // 0.0001 × 7500 reads far under where the sample went over the curve: the "o" stays.
    expect(row.values["Fe 238.204 nm"]).toBe(`${(30 * 750).toFixed(4)} o`);
    // Yttrium is an internal standard (its 371 line is "Uncal"): not answered.
    expect(row.values["Y 360.074 nm"]).toBe(`${(12 * 750).toFixed(4)} o`);
    expect(row.values["Y 371.029 nm"]).toBe("Uncal");
    expect(rl).toEqual({ name: "RL", id: "RL", values: { "Al 396.152 nm": "u", "Fe 238.204 nm": "u", "Y 360.074 nm": "u", "Y 371.029 nm": "u" }, answered: {} });

    const edits = digestDataEdits([sheet], ["Ag 328.068 nm", "Al 396.152 nm"], { analyst: "A. Analyst", sampleCount: 1 });
    const at = (name, ref) => edits[name].find((e) => e.ref === ref)?.value;
    expect(at("SOLIDS 750X", "A18")).toBe("Uplands soil");
    expect(at("SOLIDS 750X", "B18")).toBe("2026NALS02965 A06");
    expect(at("SOLIDS 750X", "D18")).toBeCloseTo(15675, 6);
    expect(at("SOLIDS 750X", "A19")).toBe("RL");
    expect(at("LIQUIDS NO DILUTION", "B5")).toBe("A. Analyst");
    expect(at("LIQUIDS NO DILUTION", "B13")).toBe(1);
  });
});
