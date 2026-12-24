import path from "path";
import AppError from "./appError.js";
import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";
export async function extractText(filePath: string) {
  const fileType = path.extname(filePath).toLowerCase();
  if (fileType === ".pdf") {
    const parser = new PDFParse({ url: filePath });
    const result = await parser.getText();
    await parser.destroy();
    return result.text;
  } else if (fileType === ".docx") {
    const result = await mammoth.extractRawText({ path: filePath });
    return result.value;
  } else {
    throw new AppError("failed processing the file", 500);
  }
}
