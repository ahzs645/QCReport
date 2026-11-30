// Derive the blank digest-data RESULTS template (templates/nals-digest-data-template.xlsx) from one
// of the lab's filled NALS_LIQUID_SOLID_DIGESTDATA_XL_20250922_REV12 workbooks:
//
//   node scripts/build-digest-data-template.mjs --source "/path/to/…_Results_….xlsx"
//
// Everything a run types is cleared: the header on LIQUIDS NO DILUTION (analyst, date, client,
// supervisor, company, reference file, sample count — the other sheets read it from there), and
// the band of every dilution sheet (rows 18–62: column A back to "Sample 1"…"Sample 45", the IDs in
// B and the readings in C:DI). The yellow the analyst gives a reading answered by a dilution is
// taken off: each band row gets the styles of the same row on a sheet the lab left untouched. The
// template's own content stays — the director, the RL tables, the formulas, the REPORT DATA
// sheets, CODES. Formula caches (array spills included) are stripped so no client value survives,
// orphaned shared strings blanked, and the author names and folder removed.

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { applyEdits, loadXlsxZip, scrubDocProps, scrubUnusedSharedStrings, sheetPathMap, stripAllFormulaCaches } from "./lib/xlsx-zip.mjs";
import { assetPath } from "../engine/assets.mjs";
import { DIGEST_DATA_BAND, DIGEST_DATA_SHEETS } from "./lib/digest-data.mjs";

const { values } = parseArgs({ options: { source: { type: "string" }, output: { type: "string" }, clean: { type: "string" } } });
if (!values.source) {
  console.error('usage: node scripts/build-digest-data-template.mjs --source "<lab digest-data RESULTS workbook>.xlsx" [--clean "LIQUIDS 10X"]');
  process.exit(1);
}
const output = values.output ?? assetPath("templates/nals-digest-data-template.xlsx");
const cleanSheet = values.clean ?? "LIQUIDS 10X";
const { firstRow, lastRow, lastColumn } = DIGEST_DATA_BAND;

const zip = await loadXlsxZip(await readFile(values.source));
const header = ["B5", "B8", "B9", "B10", "B11", "B12", "B13"].map((ref) => ({ ref, value: null }));
const names = [];
for (let row = firstRow; row <= lastRow; row += 1) names.push({ ref: `A${row}`, value: `Sample ${row - firstRow + 1}` });
const sheets = DIGEST_DATA_SHEETS.map((s) => s.name);
await applyEdits(zip, {
  setCells: Object.fromEntries(sheets.map((name) => [name, name === "LIQUIDS NO DILUTION" ? [...header, ...names] : names])),
  clearBands: Object.fromEntries(sheets.map((name) => [name, { rowStart: firstRow, rowEnd: lastRow, colStart: 2, colEnd: lastColumn }])),
});

// The band's styles, row by row, from the sheet nobody wrote on.
const map = await sheetPathMap(zip);
const rowXml = (xml, row) => new RegExp(`<row r="${row}"[^>]*>([\\s\\S]*?)</row>`).exec(xml)?.[1] ?? "";
const stylesOf = (inner) => new Map([...inner.matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>)/g)].map((m) => [m[1], /\bs="(\d+)"/.exec(m[2])?.[1] ?? null]));
const clean = await zip.file(map[cleanSheet]).async("string");
const cleanStyles = new Map();
for (let row = firstRow; row <= lastRow; row += 1) cleanStyles.set(row, stylesOf(rowXml(clean, row)));
for (const name of sheets) {
  const path = map[name];
  let xml = await zip.file(path).async("string");
  xml = xml.replace(/<row r="(\d+)"([^>]*)>([\s\S]*?)<\/row>/g, (whole, rnum, attrs, inner) => {
    const row = Number(rnum);
    if (row < firstRow || row > lastRow) return whole;
    const want = cleanStyles.get(row);
    const restyled = inner.replace(/<c r="([A-Z]+)(\d+)"([^>]*?)(\/?>)/g, (cell, col, r, cattrs, close) => {
      const style = want.get(col);
      if (style == null) return cell;
      const next = /\bs="\d+"/.test(cattrs) ? cattrs.replace(/\bs="\d+"/, `s="${style}"`) : `${cattrs} s="${style}"`;
      return `<c r="${col}${r}"${next}${close}`;
    });
    return `<row r="${rnum}"${attrs}>${restyled}</row>`;
  });
  zip.file(path, xml);
}

await stripAllFormulaCaches(zip);
await scrubUnusedSharedStrings(zip);
await scrubDocProps(zip);
const workbookXml = await zip.file("xl/workbook.xml").async("string");
zip.file("xl/workbook.xml", workbookXml.replace(/(<x15ac:absPath\b[^>]*\burl=")[^"]*(")/, "$1$2"));
await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
console.log(`wrote ${output}`);
