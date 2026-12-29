import path from "node:path";

export const uploadsDir = path.resolve(process.env.UPLOAD_DIR || "uploads");

export const resolveStoredFilePath = (storedPath: string): string =>
  path.isAbsolute(storedPath)
    ? storedPath
    : path.join(
        uploadsDir,
        path.posix.basename(storedPath.replace(/\\/g, "/")),
      );
