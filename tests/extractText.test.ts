import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { PDFParse } from "pdf-parse";
import { extractText } from "../src/utils/extractText.js";
import { buildValidDocx, buildValidPdf } from "./helpers/fixtures.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-buddy-extract-"));

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("extractText extracts text from a valid PDF fixture", async () => {
  const file = path.join(tempDir, "valid.pdf");
  fs.writeFileSync(file, buildValidPdf("Hello Study Buddy"));
  const text = await extractText(file);
  assert.match(text, /Hello Study Buddy/);
});

test("extractText extracts text from a valid DOCX fixture", async () => {
  const file = path.join(tempDir, "valid.docx");
  fs.writeFileSync(file, buildValidDocx("Hello DOCX Buddy"));
  const text = await extractText(file);
  assert.match(text, /Hello DOCX Buddy/);
});

test("scenario 4: PDFParse.destroy runs even when getText throws", async () => {
  const file = path.join(tempDir, "corrupt.pdf");
  fs.writeFileSync(file, Buffer.from("this is not a valid pdf"));

  const originalDestroy = PDFParse.prototype.destroy;
  let destroyCalls = 0;
  PDFParse.prototype.destroy = async function patchedDestroy(
    this: PDFParse,
  ) {
    destroyCalls++;
    return originalDestroy.call(this);
  };

  try {
    await assert.rejects(() => extractText(file));
  } finally {
    PDFParse.prototype.destroy = originalDestroy;
  }

  assert.equal(destroyCalls, 1);
});
