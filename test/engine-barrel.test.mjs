// Smoke test for the public engine barrel (engine/index.mjs): every advertised
// export must resolve (so a downstream consumer can import them), and a couple of
// pure functions must run end-to-end without any workbook/fs/fetch. This guards the
// callable surface the NALS Word report generator depends on.
import { describe, expect, it } from "vitest";
import * as engine from "../engine/index.mjs";

const EXPECTED_EXPORTS = [
  // orchestration
  "analyzeBatch", "analyzeFiles", "loadDrops", "classifyWorkbook", "applyIdentity",
  // workbook + spec
  "loadWorkbook", "buildSpec", "getClientSamples", "getSamples", "findHeaderFields", "clearSampleData",
  // raw parsers
  "parseIcpoesConcWorkbook", "isIcpoesConcWorkbook", "extractEsws", "buildContract", "isEswsZip",
  "parseIcWorkbook", "isIcWorkbook", "parseHotBlock", "parseLabels", "buildIdentityIndex",
  "isHotBlockWorkbook", "isLabelsWorkbook",
  // compute
  "computeReportMatrix", "detectClientSamples", "reportableAnalyteKeys", "adjustedVsUnadjusted",
  "reportableValue", "hardnessAsCaCO3", "roundSignificant", "roundDecimals", "valuesMatch",
  // qc
  "runQcCheck", "parseQcCriteria", "DEFAULT_QC_CRITERIA",
  // ingest + excel
  "ingestInstrument", "ingestIcpoes", "ingestIc", "parseQcBatch", "ingestQcBatch",
  "loadXlsxZip", "sheetPathMap", "applyEdits", "groupCellsBySheet",
  // matching + normalize
  "matchSample", "nalsNumber", "normalizeAnalyteLabel", "normalizeSampleId", "isDilution",
  "dilutionFactor", "baseSampleId", "isOverRangeValue",
  // control charts
  "controlStats", "controlLimits", "pointStatus", "rpdFromAccepted", "performance", "parseControlChartRawData",
  // .esws explorer
  "extractCalibration", "extractQc", "extractSolutionDetail", "extractRunInfo", "extractSpectra",
  "extractDefinedConcentrations", "extractQcDefinitions",
  // run diagnostics
  "SOLUTION_TYPE", "WEIGHTINGS", "DEFAULT_WEIGHTING", "DEFAULT_DIAGNOSTIC_RULES", "RULE_INFO",
  "isQcCheckRow", "isSampleRow", "calibrationBlocks", "blockStandards", "blockQcChecks",
  "expectedFromLabel", "diagnoseAnalyte", "screenRun", "whatIfSubsets",
];

describe("engine barrel", () => {
  it("re-exports the full advertised surface", () => {
    for (const name of EXPECTED_EXPORTS) {
      expect(engine[name], `missing export: ${name}`).toBeDefined();
    }
  });

  it("does not leak Node-only file helpers", () => {
    expect(engine.openWorkbook).toBeUndefined();
    expect(engine.writeJson).toBeUndefined();
    expect(engine.writeCsv).toBeUndefined();
  });

  it("runs pure compute helpers without any I/O", () => {
    expect(engine.reportableValue(0.0146, { detectionLimit: 0.007, belowLabel: "<0.007" })).toBe(0.0146);
    expect(engine.reportableValue(null, { detectionLimit: 0.007, belowLabel: "<0.007" })).toBe("NO DATA");
    expect(engine.roundSignificant(123.456, 3)).toBeCloseTo(123, 6);
    expect(engine.normalizeAnalyteLabel("Aluminum 396.152")).toEqual(expect.any(String));
  });
});

it("serves the plan's constants from the light presets entry", async () => {
  const presets = await import("../engine/presets.mjs");
  expect(presets.ICPOES_LIQUIDS_UNCERTAINTY).toHaveLength(103);
  expect(presets.COMMENT_CONDITIONS.map((c) => c.code)).toEqual(["a", "b", "c", "d", "e", "f", "u", "r", "x", "t"]);
  expect(presets.DEFAULT_SOLID_SPIKE.stock).toBe(100);
  expect(presets.COVERAGE_FACTOR).toBe(2);
});
