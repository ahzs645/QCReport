import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { buildIdentityIndex, isHotBlockWorkbook, parseHotBlock, positionCode, prepRole } from "../scripts/lib/raw-parsers/sample-prep.mjs";

describe("prepRole — QC/prep role inferred from the HotBlock sample name", () => {
  it("detects the method blank", () => expect(prepRole("Method Blank")).toBe("blank"));
  it("detects a duplicate", () => expect(prepRole("UNBC Water Jan 12, 2026 DUP")).toBe("duplicate"));
  it("detects a matrix spike", () => expect(prepRole("UNBC Water Jan 12, 2026 SPIKED")).toBe("lfmSpike"));
  it("detects the ICV standard", () => expect(prepRole("1ppm LVL 6 (100ppb Hg) ICV LVL 6")).toBe("icv"));
  it("returns null for a real client sample", () => {
    expect(prepRole("Mackenzie Treated Water")).toBeNull();
    expect(prepRole("Kitchen")).toBeNull();
  });
});

describe("positionCode — autosampler position from a NALS label", () => {
  it("extracts the A.. position", () => {
    expect(positionCode("2026NALS02598 A06")).toBe("A06");
    expect(positionCode("2026NALS02604 A10")).toBe("A10");
  });
  it("handles extra whitespace", () => expect(positionCode("2026NALS02598    A01")).toBe("A01"));
  it("returns null when there is no position", () => expect(positionCode("NALS Blank")).toBeNull());
});

describe("buildIdentityIndex — merge HotBlock + Labels on the id+position key", () => {
  const hotblock = { samples: [{ key: "2026nals02598 a06", id: "2026NALS02598 A06", position: "A06", sampleName: "Mackenzie Treated Water", prepRole: null, amount: "15mL", comments: "acid" }] };
  const labels = { rows: [{ key: "2026nals02598 a06", id: "2026NALS02598 A06", position: "A06", rackColumn: 2, rackRow: 4, acid: "2% HNO3" }] };

  it("combines name (HotBlock) and rack (Labels) under one key", () => {
    const idx = buildIdentityIndex({ hotblock, labels });
    const e = idx.get("2026nals02598 a06");
    expect(e.sampleName).toBe("Mackenzie Treated Water");
    expect(e.rack).toEqual({ column: 2, row: 4 });
  });
  it("works with only one source present (fallback principle)", () => {
    expect(buildIdentityIndex({ hotblock }).get("2026nals02598 a06").sampleName).toBe("Mackenzie Treated Water");
    expect(buildIdentityIndex({ labels }).get("2026nals02598 a06").rack).toEqual({ column: 2, row: 4 });
    expect(buildIdentityIndex({}).size).toBe(0);
  });
});

describe("prepRole — the UNBC reference water and its Rev4 names", () => {
  it("detects the reference water itself", () => {
    expect(prepRole("UNBC Water Apr 23/26")).toBe("reference");
    expect(prepRole("UNBC water Jan 12/26")).toBe("reference");
  });
  it("keeps its duplicate and spike as those roles", () => {
    expect(prepRole("UNBC Water Apr 23/26 duplicate")).toBe("duplicate");
    expect(prepRole("UNBC Water Apr 23/26 spiked ICV LVL 6")).toBe("lfmSpike");
  });
});

// A made-up digestion sheet in the shape the HotBlock template writes: a preamble of
// "Label:" / value pairs in A/B above the table, then the table's header row.
function hotBlockWorkbook(header, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Block Digest Liquids");
  ws.getCell("A17").value = "Date";
  ws.getCell("A20").value = "Filename (Reference):";
  ws.getCell("B20").value = "2026NALS09991_09992";
  ws.getRow(48).values = header;
  rows.forEach((row, i) => {
    ws.getRow(49 + i).values = row;
  });
  return wb;
}

describe("parseHotBlock — both template revisions", () => {
  const digested = new Date(Date.UTC(2026, 5, 12));
  const icvPrepped = new Date(Date.UTC(2026, 4, 22));

  it("reads a Rev4 sheet: Amount (mL), Digestion Date and ICV Date", () => {
    const wb = hotBlockWorkbook(
      ["Batch Name", "Sample Name", "Batch Number", "Amount (mL)", "Comments", "Digestion Date", "ICV Date"],
      [
        ["2026NALS09991 A01", "Method Blank", 1, "15mL", "0.3mL HNO3, 0.15mL HCl", digested, null],
        ["2026NALS09991 A02", "1ppm LVL 6 (100ppb Hg) ICV LVL 6", 2, "1.5mL", "0.3mL HNO3, 0.15mL HCl (1.5mL spike)", digested, icvPrepped],
        ["2026NALS09991 A03", "UNBC Water Apr 23/26", 3, "15mL", "0.3mL HNO3, 0.15mL HCl", digested, null],
        ["2026NALS09991 A04", "UNBC Water Apr 23/26 duplicate", 4, "15mL", "0.3mL HNO3, 0.15mL HCl", digested, null],
        ["2026NALS09991 A05", "UNBC Water Apr 23/26 spiked ICV LVL 6", 5, "1.5mL", "0.3mL HNO3, 0.15mL HCl (1.5mL spike)", digested, "May 22/26"],
        ["2026NALS09991 A06", "Test Creek Upstream", 6, "15mL", "0.3mL HNO3, 0.15mL HCl", digested, null],
      ],
    );
    expect(isHotBlockWorkbook(wb)).toBe(true);
    const parsed = parseHotBlock(wb);
    expect(parsed.batch).toBe("2026NALS09991_09992");
    expect(parsed.samples.map((s) => s.prepRole)).toEqual(["blank", "icv", "reference", "duplicate", "lfmSpike", null]);
    const icv = parsed.samples[1];
    expect(icv.amount).toBe("1.5mL");
    expect(icv.date).toEqual(digested);
    expect(icv.icvDate).toEqual(icvPrepped);
    expect(parsed.samples[4].icvDate).toBe("May 22/26");
    const client = parsed.samples[5];
    expect(client).toMatchObject({ sampleName: "Test Creek Upstream", position: "A06", batchNumber: 6, amount: "15mL", icvDate: null });
    expect(client.date).toEqual(digested);

    const entry = buildIdentityIndex({ hotblock: parsed }).get(client.key);
    expect(entry).toMatchObject({ amount: "15mL", date: digested });
    expect(buildIdentityIndex({ hotblock: parsed }).get(icv.key).icvDate).toEqual(icvPrepped);
  });

  it("still reads a Rev3 sheet: Amount (g) and Date, no ICV Date", () => {
    const wb = hotBlockWorkbook(
      ["Batch Name", "Sample Name", "Batch Number", "Amount (g)", "Comments", "Date"],
      [
        ["2026NALS09992 A01", "Method Blank", 1, "15mL", "acid", digested],
        ["2026NALS09992 A04", "UNBC Water Jan 12/26 DUP", 1, "15mL", "acid", digested],
        ["2026NALS09992 A06", "Test Well", 1, "15mL", "acid", digested],
      ],
    );
    const parsed = parseHotBlock(wb);
    expect(parsed.samples.map((s) => s.prepRole)).toEqual(["blank", "duplicate", null]);
    expect(parsed.samples[2]).toMatchObject({ sampleName: "Test Well", amount: "15mL", comments: "acid", icvDate: null });
    expect(parsed.samples[2].date).toEqual(digested);
  });
});
