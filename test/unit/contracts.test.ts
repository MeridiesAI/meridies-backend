import assert from "node:assert/strict";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { zipSync, strToU8 } from "fflate";
import { attachmentName, contractObjectPath, contractUploadBody, ownContractPath, sha256OfBytes, sniffContract } from "../../src/lib/contracts.js";

const PRACTICE = "11111111-2222-3333-4444-555555555555";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const pdf = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n");
const docx = zipSync({ "[Content_Types].xml": strToU8("<Types/>"), "word/document.xml": strToU8("<w:document/>") });

/** A one-entry zip written by hand, so its directory can say anything (a size the entry doesn't have, any method). */
function oneEntryZip(name: string, method: number, data: Uint8Array, declaredSize: number): Uint8Array {
  const n = strToU8(name);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(method, 8); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(declaredSize, 22); lh.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(method, 10); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(declaredSize, 24); cd.writeUInt16LE(n.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + data.length, 16);
  return Buffer.concat([lh, n, data, cd, n, end]);
}

/**
 * Zero bytes as one fixed-Huffman deflate block: a literal 0, then `matches` x (length 258, distance 1) at 13 bits
 * each, then end-of-block; about 160 times smaller than what it inflates to. No stored blocks: fflate's inflate into
 * a buffer of the declared size throws on one of those, but decodes every Huffman symbol, dropping writes past the end.
 */
function zeroBomb(matches: number): Buffer {
  const out = Buffer.alloc(Math.ceil((3 + 8 + 13 * matches + 7) / 8));
  let bit = 0;
  // Huffman codes are packed most significant bit first.
  const huff = (code: number, len: number) => {
    for (let i = len - 1; i >= 0; i--, bit++) if ((code >> i) & 1) out[bit >> 3] |= 1 << (bit & 7);
  };
  huff(0b110, 3); // final block, fixed codes
  huff(0x30, 8); // literal 0
  for (let m = 0; m < matches; m++) {
    huff(0xc5, 8); // length 258 (symbol 285)
    bit += 5; // distance 1 (code 00000)
  }
  bit += 7; // end of block (code 0000000)
  return out;
}

test("the bytes decide the type: PDF and DOCX, nothing else", () => {
  assert.equal(sniffContract(pdf), "application/pdf");
  assert.equal(sniffContract(docx), DOCX);
  assert.equal(sniffContract(new TextEncoder().encode("<html><script>alert(1)</script>")), null);
  assert.equal(sniffContract(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  // A zip that isn't a Word file (an xlsx, a jar) is refused; so is a truncated zip.
  assert.equal(sniffContract(zipSync({ "xl/workbook.xml": strToU8("<x/>") })), null);
  assert.equal(sniffContract(docx.subarray(0, 20)), null);
  assert.equal(sniffContract(new Uint8Array()), null);
  // word/document.xml stored or deflated, as before; any other method (here bzip2) is refused, as before.
  const xml = strToU8("<w:document/>");
  assert.equal(sniffContract(zipSync({ "word/document.xml": xml }, { level: 0 })), DOCX);
  assert.equal(sniffContract(oneEntryZip("word/document.xml", 12, xml, xml.length)), null);
});

test("a zip bomb costs nothing: only the zip's directory is read, nothing is inflated (sweep 2026-11-28, C5)", () => {
  // word/document.xml says it is 1,000 bytes, but its 1.6 MB of deflate data inflate to 256 MiB. fflate's unzipSync
  // decoded every byte of that on the event loop before answering (about 0.6 s; about 20 s at the 10 MB upload cap).
  const stream = zeroBomb(Math.ceil((256 * 1024 * 1024) / 258));
  assert.ok(stream.length < 2 * 1024 * 1024);
  assert.throws(() => inflateRawSync(stream, { maxOutputLength: 2 * 1024 * 1024 }), { code: "ERR_BUFFER_TOO_LARGE" }); // it really is a bomb
  const bomb = oneEntryZip("word/document.xml", 8, stream, 1000);
  const t = performance.now();
  const type = sniffContract(bomb);
  const ms = performance.now() - t;
  assert.ok(ms < 100, `took ${ms.toFixed(0)} ms`);
  // The verdict is the directory's, as for any zip listing word/document.xml. Nothing on the server ever unpacks a
  // contract (a family downloads it, and their Word refuses a corrupt file), so the bomb is inert once stored.
  assert.equal(type, DOCX);
});

test("object paths are the practice's own folder, uuid-named, of a known type", () => {
  const path = contractObjectPath(PRACTICE, "application/pdf");
  assert.match(path, new RegExp(`^${PRACTICE}/[0-9a-f-]{36}\\.pdf$`));
  assert.equal(ownContractPath(path, PRACTICE), "application/pdf");
  assert.equal(ownContractPath(path, "99999999-2222-3333-4444-555555555555"), null);
  assert.equal(ownContractPath(`${PRACTICE}/../x.pdf`, PRACTICE), null);
  assert.equal(ownContractPath(`${PRACTICE}/evil.pdf`, PRACTICE), null);
  assert.equal(ownContractPath(`${PRACTICE}/${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}.exe`, PRACTICE), null);
  assert.equal(ownContractPath(null, PRACTICE), null);
});

test("an upload names a PDF or DOCX of at most 10 MB", () => {
  assert.ok(contractUploadBody.parse({ contentType: "application/pdf", sizeBytes: 1000 }));
  assert.throws(() => contractUploadBody.parse({ contentType: "image/png", sizeBytes: 1000 }));
  assert.throws(() => contractUploadBody.parse({ contentType: "application/pdf", sizeBytes: 11 * 1024 * 1024 }));
  assert.throws(() => contractUploadBody.parse({ contentType: "application/pdf", sizeBytes: 1000, extra: 1 }));
});

test("the hash is the file's SHA-256", () => {
  assert.equal(sha256OfBytes(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("an attachment keeps a safe name with its extension", () => {
  assert.equal(attachmentName("Engagement letter", "application/pdf"), "Engagement letter.pdf");
  assert.equal(attachmentName("terms.PDF", "application/pdf"), "terms.PDF");
  assert.equal(attachmentName('a/b\\c:"d"', "application/pdf"), "a b c d.pdf");
  assert.equal(attachmentName("", "application/pdf"), "Contract.pdf");
});
