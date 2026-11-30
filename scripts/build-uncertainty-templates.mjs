// Derive the two blank uncertainty templates from the lab's own workbooks:
//
//   node scripts/build-uncertainty-templates.mjs \
//     --budget "/path/NALS_ICPOESLiquids_MeasurementUncertainty_XL_…_Rev1.xlsx" \
//     --check  "/path/…_UncertaintyCheckfor….xlsx"
//
// templates/nals-uncertainty-budget-template.xlsx — the measurement-uncertainty workbook with every
//   data row cleared (the runs, dates, sample ids and readings of Steps 1–5, and the pasted results
//   of the Final Results summary). Its formulas, the RL and expected-value rows, the instructions,
//   styles and Revision History stay. Re-filled with a year's data, it recomputes Step 6.
// templates/nals-uncertainty-check-template.xlsx — the one-line duplicate check (the lab's sheet
//   "Regarding Equation 2"): its equation picture, bar chart and U(c) formulas stay; the line, its
//   constants, the pair and the conclusion are cleared for the app to fill.
//
// Formula caches are stripped, orphaned shared strings blanked, authors and the folder removed.

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import ExcelJS from "exceljs";
import { applyEdits, loadXlsxZip, scrubDocProps, scrubUnusedSharedStrings, stripAllFormulaCaches } from "./lib/xlsx-zip.mjs";
import { assetPath } from "../engine/assets.mjs";

const { values } = parseArgs({ options: { budget: { type: "string" }, check: { type: "string" } } });
if (!values.budget || !values.check) {
  console.error("usage: node scripts/build-uncertainty-templates.mjs --budget <Rev1 workbook> --check <uncertainty check workbook>");
  process.exit(1);
}

async function finish(zip, output) {
  await stripAllFormulaCaches(zip);
  await scrubUnusedSharedStrings(zip);
  await scrubDocProps(zip);
  const workbookXml = await zip.file("xl/workbook.xml").async("string");
  zip.file("xl/workbook.xml", workbookXml.replace(/(<x15ac:absPath\b[^>]*\burl=")[^"]*(")/, "$1$2"));
  await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  console.log(`wrote ${output}`);
}

const col = (n) => {
  let s = "";
  for (let c = n; c > 0; c = Math.floor((c - 1) / 26)) s = String.fromCharCode(65 + ((c - 1) % 26)) + s;
  return s;
};
const isFormula = (v) => v && typeof v === "object" && ("formula" in v || "sharedFormula" in v);

// The budget workbook: a data row holds a typed number in the line columns (D onward).
{
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await readFile(values.budget));
  const setCells = {};
  for (const ws of wb.worksheets) {
    if (!/^Step [1-5]\b|^Final Results/.test(ws.name)) continue;
    const cells = [];
    for (let r = 1; r <= ws.rowCount; r += 1) {
      const row = ws.getRow(r);
      let typed = false;
      for (let c = 4; c <= ws.columnCount; c += 1) {
        const v = row.getCell(c).value;
        if (typeof v === "number" || (typeof v === "string" && /^-?\d/.test(v))) typed = true;
      }
      if (!typed) {
        // A row of formulas that repeats a data row's run, date and sample id as typed labels.
        for (let c = 1; c <= 3; c += 1) {
          const v = row.getCell(c).value;
          if (v instanceof Date || (typeof v === "string" && /\d{4}\s*NALS|_OES$|\d{4}$/.test(v))) cells.push({ ref: `${col(c)}${r}`, value: null });
        }
        continue;
      }
      const label = String(row.getCell(3).value ?? "");
      if (/Running RL|Expected Value/i.test(label)) continue; // the method's constants, not a year's data
      const first = /^Final Results/.test(ws.name) ? 4 : 1;
      for (let c = first; c <= ws.columnCount; c += 1) {
        const v = row.getCell(c).value;
        if (v != null && !isFormula(v)) cells.push({ ref: `${col(c)}${r}`, value: null });
      }
    }
    setCells[ws.name] = cells;
    console.log(`${ws.name}: ${cells.length} data cells cleared`);
  }
  const zip = await loadXlsxZip(await readFile(values.budget));
  await applyEdits(zip, { setCells });
  await finish(zip, assetPath("templates/nals-uncertainty-budget-template.xlsx"));
}

// The one-line duplicate check.
{
  const zip = await loadXlsxZip(await readFile(values.check));
  const clear = ["B24", "B31", "B27", "B28", "B29", "A33", "B33", "A34", "B34", "A36", "A37", "A40", "A41", "A44"];
  await applyEdits(zip, { setCells: { Sheet1: clear.map((ref) => ({ ref, value: null })) } });
  await finish(zip, assetPath("templates/nals-uncertainty-check-template.xlsx"));
}
