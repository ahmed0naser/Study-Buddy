import type { Request } from "express";
import catchAsync from "../utils/catchasync.js";
import { Document } from "../models/Document.js";
import AppError from "../utils/appError.js";
import { extractText } from "../utils/extractText.js";

export const createDocument = catchAsync(async (req: Request, res, next) => {
  if (!req.file) return next(new AppError("No file uploaded", 400));
  const title = req.body.title || req.file.originalname.split(".")[0];
  const document = await Document.create({
    user: req.user!._id,
    title,
    extractedText: "",
    status: "Processing",
    originalName: req.file.originalname,
    path: req.file.path,
  });
  const extractedText = await extractText(req.file.path);
  let updatedDocument;
  if (!extractedText) {
    document.status = "Failed";
  } else {
    document.status = "Ready";
    document.extractedText = extractedText;
  }
  await document.save();
  res.json({
    status: "success",
    data: {
      document,
    },
  });
});
