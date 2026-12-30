import assert from "node:assert/strict";
import { test } from "node:test";
import { itemsFromFields, rowsFromItems } from "../../src/lib/cds/cdsPdfText.js";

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
