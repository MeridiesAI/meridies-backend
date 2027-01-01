/**
 * A Common Data Set PDF's text, one PRINTED ROW per line. lib/pdfText.extract.ts keeps the order the PDF draws its text
 * in, which suits prose; many CDS PDFs draw a table's labels first and its numbers later, so a label and its number
 * landed far apart and cdsPdf.ts's "the quote holds the number" check dropped nearly everything. Here every run on a
 * page is placed by position: runs whose baselines are close form a row, read left to right. Some colleges publish the
 * CDS as a fillable form: the answers are in form fields, not in the text, so filled fields are placed the same way.
 */

import { getResolvedPDFJS } from "unpdf";
import { PDFJS_OPTIONS } from "../pdfText.options.js";

type Run = { s: string; x: number; y: number; w: number; h: number };

/** Rows of a page from PDF.js text items (their `transform` holds x and the baseline y; y grows upward). Pure. */
export function rowsFromItems(items: ReadonlyArray<object>): string[] {
  const runs: Run[] = [];
  for (const raw of items) {
    const it = raw as { str?: unknown; transform?: number[]; width?: number; height?: number };
    if (typeof it.str !== "string" || !it.str.trim() || !Array.isArray(it.transform)) continue;
    runs.push({ s: it.str.trim(), x: it.transform[4] ?? 0, y: it.transform[5] ?? 0, w: it.width ?? 0, h: it.height || Math.abs(it.transform[3] ?? 0) || 1 });
  }
  runs.sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: { y: number; h: number; runs: Run[] }[] = [];
  for (const r of runs) {
    const row = rows[rows.length - 1];
    // Against the row's first baseline, not the last run's, so close rows can't chain into one.
    if (row && row.y - r.y <= 0.4 * Math.min(row.h, r.h)) row.runs.push(r);
    else rows.push({ y: r.y, h: r.h, runs: [r] });
  }
  return rows.map((row) => {
    let out = "";
    let end = 0;
    let prev: Run | null = null;
    for (const r of row.runs.sort((a, b) => a.x - b.x)) {
      // Runs that touch are one word or number ("1," + "234"); a gap is a space.
      // Two digits join only when they really continue: no overlap, and the same size and baseline (not a footnote mark).
      const gap = r.x - end;
      const digits = prev !== null && /\d$/.test(prev.s) && /^\d/.test(r.s);
      const continues = prev !== null && gap <= 0.12 * r.h && (!digits || (gap > -0.05 * r.h && Math.abs(prev.h - r.h) < 0.1 * r.h && Math.abs(prev.y - r.y) < 0.05 * r.h));
      out += out && !continues ? ` ${r.s}` : r.s;
      end = r.x + r.w;
      prev = r;
    }
    return out;
  });
}

/** A page's FILLED form fields as text items, on the baseline of the label beside them. A ticked box reads "X". Pure. */
export function itemsFromFields(annotations: ReadonlyArray<object>): object[] {
  const out: object[] = [];
  for (const raw of annotations) {
    const a = raw as { fieldValue?: unknown; fieldType?: unknown; rect?: number[]; checkBox?: boolean; radioButton?: boolean; exportValue?: unknown; buttonValue?: unknown; hidden?: boolean };
    if (a.hidden || !Array.isArray(a.rect) || a.rect.length < 4) continue;
    let str = "";
    if (a.fieldType === "Tx" || a.fieldType === "Ch") str = (Array.isArray(a.fieldValue) ? a.fieldValue.join(" ") : typeof a.fieldValue === "string" ? a.fieldValue : "").trim();
    else if (a.checkBox) str = typeof a.fieldValue === "string" && a.fieldValue !== "Off" && a.fieldValue === a.exportValue ? "X" : "";
    else if (a.radioButton) str = typeof a.fieldValue === "string" && a.fieldValue !== "Off" && a.fieldValue === a.buttonValue ? "X" : "";
    if (!str) continue;
    const [x1, y1, x2, y2] = a.rect as [number, number, number, number];
    const h = Math.min(10, Math.abs(y2 - y1));
    // Text sits about a third of its height below the middle of its field.
    out.push({ str, transform: [h, 0, 0, h, Math.min(x1, x2), (y1 + y2) / 2 - h * 0.33], width: Math.min(Math.abs(x2 - x1), str.length * h * 0.5), height: h });
  }
  return out;
}

export async function cdsPdfText(bytes: Uint8Array, maxPages: number, maxChars: number): Promise<{ text: string; pages: number }> {
  const { getDocument } = await getResolvedPDFJS();
  const task = getDocument({ data: new Uint8Array(bytes), ...PDFJS_OPTIONS });
  try {
    const pdf = await task.promise;
    const pages = Math.min(pdf.numPages, maxPages);
    let text = "";
    for (let i = 1; i <= pages && text.length < maxChars; i++) {
      const page = await pdf.getPage(i);
      const items = [...(await page.getTextContent()).items, ...itemsFromFields(await page.getAnnotations())];
      text += rowsFromItems(items).join("\n") + "\n";
      page.cleanup();
    }
    return { text: text.slice(0, maxChars), pages };
  } finally {
    await task.destroy();
  }
}
