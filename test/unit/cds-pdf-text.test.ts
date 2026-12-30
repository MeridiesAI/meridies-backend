import assert from "node:assert/strict";
import { test } from "node:test";
import { cdsPdfText, itemsFromFields, rowsFromItems } from "../../src/lib/cds/cdsPdfText.js";

// The printed-row reading of a Common Data Set PDF (lib/cds/cdsPdfText.ts).

const at = (str: string, x: number, y: number, width = str.length * 5) => ({ str, transform: [10, 0, 0, 10, x, y], width, height: 10 });

test("labels drawn first and numbers later still come out as rows, left to right, top to bottom", () => {
  const items = [at("Total who applied", 50, 700), at("Total who were admitted", 50, 680), at("60,247", 400, 700), at("2,557", 400, 681)];
  assert.deepEqual(rowsFromItems(items), ["Total who applied 60,247", "Total who were admitted 2,557"]);
});

test("a number split into touching runs is one number; separate columns stay separate; close rows don't chain", () => {
  assert.deepEqual(rowsFromItems([at("1,", 100, 500, 10), at("234", 110, 500, 15), at("99", 200, 500)]), ["1,234 99"]);
  assert.deepEqual(rowsFromItems([at("a", 10, 100), at("b", 20, 96.5), at("c", 30, 93)]), ["a b", "c"]);
  assert.deepEqual(rowsFromItems([{ type: "beginMarkedContent" }, at("  ", 1, 1)]), []);
});

test("filled form fields land on their label's row; empty, hidden and unticked fields are left out", () => {
  const fields = itemsFromFields([
    { fieldType: "Tx", fieldValue: "72523", rect: [400, 695, 460, 711] },
    { fieldType: "Tx", fieldValue: "", rect: [400, 675, 460, 691] },
    { fieldType: "Tx", fieldValue: "5", rect: [400, 655, 460, 671], hidden: true },
    { fieldType: "Btn", checkBox: true, fieldValue: "Off", exportValue: "Yes", rect: [400, 635, 410, 645] },
    { fieldType: "Btn", checkBox: true, fieldValue: "Yes", exportValue: "Yes", rect: [400, 615, 410, 625] },
  ]);
  assert.deepEqual(fields.map((f) => (f as { str: string }).str), ["72523", "X"]);
  assert.deepEqual(rowsFromItems([at("Total who applied", 50, 700), ...fields.slice(0, 1)]), ["Total who applied 72523"]);
});

test("touching table cells, overlapping digits and a raised footnote mark never make a longer number", () => {
  assert.deepEqual(rowsFromItems([at("400", 100, 500, 20), at("820", 118, 500, 15)]), ["400 820"]);
  const mark = { str: "2", transform: [6, 0, 0, 6, 120, 503], width: 3, height: 6 };
  assert.deepEqual(rowsFromItems([at("234", 100, 500, 20), mark]).join(" ").match(/2342/), null);
});

test("ticked radio and check boxes read X; the other choice doesn't", () => {
  const radio = (buttonValue: string, x: number) => ({ fieldType: "Btn", radioButton: true, fieldValue: "Yes", buttonValue, rect: [x, 0, x + 10, 10] });
  assert.equal(itemsFromFields([radio("Yes", 10), radio("No", 40)]).length, 1);
});

/** A one-page PDF: a label drawn as text and, beside it, a filled text field. */
function formPdf(): Uint8Array {
  const draw = "BT /F 10 Tf 50 700 Td (Total who applied) Tj ET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /DR << /Font << /F 5 0 R >> >> /DA (/F 10 Tf 0 g) >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> /Annots [6 0 R] >>",
    `<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /V (72523) /DA (/F 10 Tf 0 g) /F 4 /Rect [400 696 460 710] /P 3 0 R >>",
  ];
  let out = "%PDF-1.7\n";
  const at: number[] = [];
  objs.forEach((o, i) => {
    at.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

test("a real fillable PDF: the answer in the form field lands beside its printed label", async () => {
  const { text, pages } = await cdsPdfText(formPdf(), 10, 10_000);
  assert.equal(pages, 1);
  assert.match(text, /Total who applied 72523/);
});
