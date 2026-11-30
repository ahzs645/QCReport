import fs from "node:fs";
import JSZip from "jszip";
import ExcelJS from "exceljs";
import { extractEsws, buildContract, markQcFailures } from "./lib/raw-parsers/icpoes-esws.mjs";
import { extractQcDefinitions } from "./lib/raw-parsers/esws-explore.mjs";
import { normalizeAnalyteLabel } from "./lib/raw-parsers/normalize.mjs";
const [esws, xlsx, sheet] = process.argv.slice(2);
const zip = await JSZip.loadAsync(fs.readFileSync(esws));
const ex = markQcFailures(await extractEsws(zip), await extractQcDefinitions(zip));
const contract = buildContract(ex, sheet === "Concentration" ? "adjusted" : "unadjusted");
const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(xlsx);
const ws = wb.getWorksheet(sheet);
const head = ws.getRow(1).values; const rows = []; ws.eachRow((row, r) => { if (r > 1) rows.push(row.values); });
let j = 0, same = 0, diff = 0; const ex2 = [];
for (const crow of contract.rows) {
  while (j < rows.length && String(rows[j][3]).trim() !== crow.label) j++;
  const er = rows[j++]; if (!er) continue;
  for (let c = 4; c < head.length; c++) {
    const key = normalizeAnalyteLabel(String(head[c]).replace(/ mg\/L| ug\/L| µg\/L/, ""));
    const want = er[c]; const got = crow.values[key];
    if (want == null || got == null || String(want).trim() === "--") continue;
    const w = String(want).trim(); const g = typeof got === "number" ? got.toFixed(4) : String(got);
    if (w === g || (typeof got === "number" && Number(w) === got)) same++; else { diff++; if (ex2.length < 12) ex2.push(`${crow.label} | ${head[c]} | app ${g} | export ${w}`); }
  }
}
console.log(sheet, "same", same, "differ", diff); for (const e of ex2) console.log("  ", e);
