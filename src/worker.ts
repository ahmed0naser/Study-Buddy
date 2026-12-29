import "dotenv/config";
import mongoose from "mongoose";
import connectDB from "./config/db.js";
import {
  failExhaustedDocuments,
  processNextDocument,
} from "./services/documentProcessor.js";

const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS) || 2000;

let shuttingDown = false;
let wakeSleep: (() => void) | null = null;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      wakeSleep = null;
      resolve();
    }, ms);
    wakeSleep = () => {
      clearTimeout(timeout);
      wakeSleep = null;
      resolve();
    };
  });

const stop = (signal: string) => {
  console.log(`Received ${signal}, shutting down document worker`);
  shuttingDown = true;
  wakeSleep?.();
};

process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));

async function run() {
  await connectDB();
  console.log("Document worker started");

  try {
    while (!shuttingDown) {
      try {
        await failExhaustedDocuments();
        if (shuttingDown) break;
        const processed = await processNextDocument();
        if (!processed && !shuttingDown) {
          await sleep(pollIntervalMs);
        }
      } catch (error) {
        console.error(
          "Worker loop error:",
          error instanceof Error ? error.message : error,
        );
        if (!shuttingDown) {
          await sleep(pollIntervalMs);
        }
      }
    }
  } finally {
    await mongoose.disconnect();
  }

  console.log("Document worker stopped");
}

run().catch((error) => {
  console.error(
    "Document worker failed to start:",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});
