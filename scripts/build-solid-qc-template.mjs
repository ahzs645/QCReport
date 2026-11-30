// Derive a blank solids QC template from one of the lab's filled workbooks on that layout:
// NALS_SOLIDICPOES_QC_XL_20250725_Rev1 (templates/nals-solid-qc-template.xlsx, the default
// output) or Canfor's pulp-ash copy, NALS_CanforPULPASH_QC_XL_20250725_Rev1:
//
//   node scripts/build-solid-qc-template.mjs --source "/path/to/…_QC_….xlsx"
//   node scripts/build-solid-qc-template.mjs --source "/path/to/…_CanforPULPASH_QC_….xlsx" \
//     --output templates/nals-canfor-pulp-ash-qc-template.xlsx
//
// Everything a batch types is cleared — the header (B6, B9–B14), the spike sample amount (B21),
// the band's names and readings (B26:DI37), the analysts' comments (P64:P116) — on both the BATCH
// and BATCH VERIFICATION pairs. The template's own defaults stay (tube volume, spike stock and
// volume in B17–B20, the director, the formulas, the CODES tables, the slicers and the styling,
// including the lab's typed "IC Metal" for aluminium in L65). Formula caches are stripped so no
// client value survives, orphaned shared strings blanked, and the author names and folder removed.

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { applyEdits, loadXlsxZip, scrubDocProps, scrubUnusedSharedStrings, stripAllFormulaCaches } from "./lib/xlsx-zip.mjs";
import { assetPath } from "../engine/assets.mjs";

const { values } = parseArgs({ options: { source: { type: "string" }, output: { type: "string" } } });
if (!values.source) {
  console.error('usage: node scripts/build-solid-qc-template.mjs --source "<lab solid QC workbook>.xlsx"');
  process.exit(1);
}
const output = values.output ?? assetPath("templates/nals-solid-qc-template.xlsx");

const zip = await loadXlsxZip(await readFile(values.source));
const header = ["B6", "B9", "B10", "B11", "B12", "B13", "B14", "B21"].map((ref) => ({ ref, value: null }));
await applyEdits(zip, {
  setCells: {
    BATCH: [{ ref: "B4", value: "A" }, ...header],
    "BATCH VERIFICATION": [{ ref: "B4", value: "A" }, ...header],
  },
  clearBands: {
    BATCH: { rowStart: 26, rowEnd: 37, colStart: 2, colEnd: 113 },
    "BATCH VERIFICATION": { rowStart: 26, rowEnd: 37, colStart: 2, colEnd: 113 },
    "SUMMARY TABLE": { rowStart: 64, rowEnd: 116, colStart: 16, colEnd: 16 },
    "SUMMARY TABLE VERIFICATION": { rowStart: 64, rowEnd: 116, colStart: 16, colEnd: 16 },
  },
});
await stripAllFormulaCaches(zip);
await scrubUnusedSharedStrings(zip);
await scrubDocProps(zip);
// The lab copy's SharePoint folder (it names the client's project) is not part of the template.
const workbookXml = await zip.file("xl/workbook.xml").async("string");
zip.file("xl/workbook.xml", workbookXml.replace(/(<x15ac:absPath\b[^>]*\burl=")[^"]*(")/, "$1$2"));
await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
console.log(`wrote ${output}`);
