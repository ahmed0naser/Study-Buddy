import fs from "node:fs";
import { access } from "node:fs/promises";
import { Document } from "../models/Document.js";
import AppError from "../utils/appError.js";
import { extractText } from "../utils/extractText.js";
import { resolveStoredFilePath } from "../config/paths.js";

const getMaxAttempts = () =>
  Number(process.env.MAX_PROCESSING_ATTEMPTS) || 3;
const getLockTtlMs = () =>
  Number(process.env.PROCESSING_LOCK_MS) || 5 * 60 * 1000;
const getRetryBackoffMs = () =>
  Number(process.env.RETRY_BACKOFF_MS) || 30 * 1000;

const PERMANENT_FAILURES = new Set([
  "FILE_MISSING",
  "EMPTY_EXTRACTED_TEXT",
  "UNSUPPORTED_FILE_TYPE",
]);

const getSafeFailureReason = (error: unknown): string => {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return "FILE_MISSING";
  }
  if (error instanceof AppError) {
    if (error.message === "failed processing the file") {
      return "UNSUPPORTED_FILE_TYPE";
    }
    if (error.message === "Empty extracted text") {
      return "EMPTY_EXTRACTED_TEXT";
    }
    return "EXTRACTION_FAILED";
  }
  return "EXTRACTION_FAILED";
};

export async function failExhaustedDocuments(): Promise<void> {
  const now = new Date();
  const lockExpiry = new Date(now.getTime() - getLockTtlMs());
  await Document.updateMany(
    {
      status: "Processing",
      attempts: { $gte: getMaxAttempts() },
      $or: [{ lockedAt: null }, { lockedAt: { $lt: lockExpiry } }],
    },
    {
      $set: {
        status: "Failed",
        processingError: "PROCESSING_ATTEMPTS_EXHAUSTED",
        lockedAt: null,
        nextAttemptAt: null,
        processedAt: now,
      },
    },
  );
}

export async function processNextDocument(): Promise<boolean> {
  const now = new Date();
  const lockExpiry = new Date(now.getTime() - getLockTtlMs());

  // Atomic claim: only one worker can acquire a given document at a time.
  // Legacy Processing documents without `attempts`/`nextAttemptAt` are treated
  // as attempts = 0 and immediately eligible.
  const document = await Document.findOneAndUpdate(
    {
      status: "Processing",
      $and: [
        {
          $or: [
            { attempts: { $exists: false } },
            { attempts: { $lt: getMaxAttempts() } },
          ],
        },
        {
          $or: [{ lockedAt: null }, { lockedAt: { $lt: lockExpiry } }],
        },
        {
          $or: [
            { nextAttemptAt: null },
            { nextAttemptAt: { $lte: now } },
            { nextAttemptAt: { $exists: false } },
          ],
        },
      ],
    },
    {
      $set: { lockedAt: now, nextAttemptAt: null },
      $inc: { attempts: 1 },
    },
    { sort: { createdAt: 1 }, new: true },
  );
  if (!document) return false;

  const finalizeFilter = {
    _id: document._id,
    status: "Processing" as const,
    lockedAt: document.lockedAt,
  };
  const markFailed = (reason: string) =>
    Document.updateOne(finalizeFilter, {
      $set: {
        status: "Failed",
        processingError: reason,
        lockedAt: null,
        nextAttemptAt: null,
        processedAt: new Date(),
      },
    });

  try {
    const filePath = resolveStoredFilePath(document.path);
    await access(filePath, fs.constants.R_OK);
    const extractedText = await extractText(filePath);
    if (!extractedText) {
      throw new AppError("Empty extracted text", 422);
    }
    const result = await Document.updateOne(finalizeFilter, {
      $set: {
        status: "Ready",
        extractedText,
        processingError: null,
        lockedAt: null,
        nextAttemptAt: null,
        processedAt: new Date(),
      },
    });
    if (result.modifiedCount === 0) {
      console.warn(
        `Skipped stale document result for ${String(document._id)}`,
      );
    }
  } catch (error) {
    const reason = getSafeFailureReason(error);
    console.warn(
      `Document processing failed for ${String(document._id)}: ${reason}`,
    );
    if (
      PERMANENT_FAILURES.has(reason) ||
      document.attempts >= getMaxAttempts()
    ) {
      await markFailed(reason);
    } else {
      await Document.updateOne(finalizeFilter, {
        $set: {
          lockedAt: null,
          nextAttemptAt: new Date(Date.now() + getRetryBackoffMs()),
        },
      });
    }
  }

  return true;
}
