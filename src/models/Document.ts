import mongoose from "mongoose";
interface IDocument {
  user: mongoose.Types.ObjectId;
  title: string;
  originalName: string;
  path: string;
  extractedText: string;
  status: "Processing" | "Ready" | "Failed";
  attempts: number;
  lockedAt: Date | null;
  nextAttemptAt: Date | null;
  processingError: string | null;
  processedAt: Date | null;
}
const documentSchema = new mongoose.Schema<IDocument>(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    title: {
      type: String,
      required: [true, "Provide a title for the document"],
    },
    originalName: {
      type: String,
      required: [true, "File must have an original name"],
    },
    path: { type: String, required: [true, "File must have a path"] },
    extractedText: { type: String, default: "" },
    status: {
      type: String,
      enum: ["Processing", "Ready", "Failed"],
      default: "Processing",
    },
    attempts: { type: Number, default: 0 },
    lockedAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    processingError: { type: String, default: null },
    processedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        const serialized = ret as unknown as Record<string, unknown>;
        delete serialized.lockedAt;
        delete serialized.attempts;
        delete serialized.nextAttemptAt;
        delete serialized.processingError;
        delete serialized.processedAt;
        return ret;
      },
    },
  },
);
documentSchema.index({ status: 1, lockedAt: 1, createdAt: 1 });
export const Document = mongoose.model<IDocument>("Document", documentSchema);
