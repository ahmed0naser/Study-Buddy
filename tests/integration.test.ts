import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, beforeEach, test } from "node:test";
import mongoose from "mongoose";
import { buildValidDocx, buildValidPdf } from "./helpers/fixtures.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const testUri = process.env.TEST_DB_CONNECTION_STRING;
if (!testUri) {
  throw new Error(
    "TEST_DB_CONNECTION_STRING is required. Integration tests need an isolated/disposable MongoDB database (e.g. mongodb://127.0.0.1:27017/study_buddy_it_<random>) and will refuse to use the normal development database.",
  );
}

const dbName = (() => {
  const parsed = new URL(testUri);
  const name = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!name || !/(^|[_-])(test|it)([_-]|$)/i.test(name)) {
    throw new Error(
      `Refusing to run integration tests against database "${name || "<none>"}": database name must clearly be an isolated test database (e.g. study_buddy_it_123).`,
    );
  }
  return name;
})();

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "study-buddy-it-"));
const uploadDir = path.join(tempDir, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

let apiUrl = "";
let apiProcess: ChildProcess | null = null;
let apiStdout = "";
let apiStderr = "";
let authToken = "";
let userId = "";

const activeWorkers = new Set<WorkerHandle>();

interface WorkerHandle {
  child: ChildProcess;
  launcher: boolean;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  label: string,
  timeoutMs = 15000,
  intervalMs = 50,
): Promise<NonNullable<T>> {
  const started = Date.now();
  let lastError: unknown;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value as NonNullable<T>;
    } catch (error) {
      lastError = error;
    }
    await sleep(intervalMs);
  }
  const suffix =
    lastError instanceof Error ? ` (last error: ${lastError.message})` : "";
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not get a free port"));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DB_CONNECTION_STRING: testUri,
    JWT_SECRET: "integration-test-secret",
    JWT_EXPIRATION: "1h",
    UPLOAD_DIR: uploadDir,
    WORKER_POLL_INTERVAL_MS: "100",
    PROCESSING_LOCK_MS: "30000",
    MAX_PROCESSING_ATTEMPTS: "3",
    RETRY_BACKOFF_MS: "300",
    ...extra,
  };
}

function documents() {
  return mongoose.connection.collection("documents");
}

async function getDoc(id: string | mongoose.Types.ObjectId) {
  return documents().findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
}

function startWorker(
  extraEnv: Record<string, string> = {},
  options: { launcher?: boolean } = {},
): WorkerHandle {
  const launcher = options.launcher ?? false;
  const entry = launcher
    ? "tests/helpers/workerLauncher.ts"
    : "src/worker.ts";
  const child = spawn(process.execPath, ["--import", "tsx", entry], {
    cwd: repoRoot,
    env: childEnv(extraEnv),
    stdio: launcher
      ? ["ignore", "pipe", "pipe", "ipc"]
      : ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    },
  );
  const handle: WorkerHandle = {
    child,
    launcher,
    stdout: () => stdout,
    stderr: () => stderr,
    exited,
  };
  activeWorkers.add(handle);
  void exited.then(() => activeWorkers.delete(handle));
  return handle;
}

async function waitForWorkerStarted(worker: WorkerHandle): Promise<void> {
  await waitFor(
    () => {
      if (worker.child.exitCode !== null) {
        throw new Error(
          `Worker exited before starting (code ${worker.child.exitCode}). stdout=${worker.stdout()} stderr=${worker.stderr()}`,
        );
      }
      return worker.stdout().includes("Document worker started");
    },
    "worker to start",
    15000,
    25,
  );
}

async function forceStopWorkers(): Promise<void> {
  const workers = [...activeWorkers];
  for (const worker of workers) {
    if (worker.child.exitCode === null) worker.child.kill();
  }
  await Promise.race([
    Promise.all(workers.map((worker) => worker.exited)),
    sleep(5000),
  ]);
  activeWorkers.clear();
}

async function gracefulStopWorker(
  worker: WorkerHandle,
  signal: "SIGTERM" | "SIGINT" = "SIGTERM",
  timeoutMs = 30000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (worker.launcher) {
    worker.child.send({ type: "emitSignal", name: signal });
  } else if (process.platform !== "win32") {
    worker.child.kill(signal);
  } else {
    throw new Error("Graceful signal test requires the IPC launcher on Windows");
  }
  const result = await Promise.race([
    worker.exited,
    sleep(timeoutMs).then(() => {
      throw new Error(
        `Worker did not exit within ${timeoutMs}ms. stdout=${worker.stdout()} stderr=${worker.stderr()}`,
      );
    }),
  ]);
  return result;
}

async function upload(
  filename: string,
  content: Buffer,
  mimeType: string,
): Promise<{ status: number; json: any }> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([new Uint8Array(content)], { type: mimeType }),
    filename,
  );
  const response = await fetch(`${apiUrl}/api/v1/upload/`, {
    method: "POST",
    headers: { Authorization: `Bearer ${authToken}` },
    body: form,
  });
  const json = await response.json();
  return { status: response.status, json };
}

function clearUploadDir(): void {
  fs.mkdirSync(uploadDir, { recursive: true });
  for (const entry of fs.readdirSync(uploadDir)) {
    fs.rmSync(path.join(uploadDir, entry), { force: true, recursive: true });
  }
}

async function seedDocument(
  fields: Record<string, unknown>,
): Promise<mongoose.Types.ObjectId> {
  const now = new Date();
  const _id = new mongoose.Types.ObjectId();
  await documents().insertOne({
    _id,
    user: new mongoose.Types.ObjectId(userId),
    title: "Seeded document",
    originalName: "seeded.pdf",
    path: path.join(uploadDir, "seeded.pdf"),
    extractedText: "",
    status: "Processing",
    attempts: 0,
    lockedAt: null,
    nextAttemptAt: null,
    processingError: null,
    processedAt: null,
    createdAt: now,
    updatedAt: now,
    __v: 0,
    ...fields,
  });
  return _id;
}

async function waitForServer(): Promise<void> {
  await waitFor(
    async () => {
      if (apiProcess?.exitCode !== null && apiProcess?.exitCode !== undefined) {
        throw new Error(
          `API exited early (code ${apiProcess.exitCode}). stdout=${apiStdout} stderr=${apiStderr}`,
        );
      }
      const response = await fetch(`${apiUrl}/health`);
      return response.ok;
    },
    "API server to become healthy",
    15000,
    100,
  );
}

before(async () => {
  await mongoose.connect(testUri!);
  const port = await getFreePort();
  apiUrl = `http://127.0.0.1:${port}`;
  apiProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: repoRoot,
    env: childEnv({ PORT: String(port) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  apiProcess.stdout?.on("data", (chunk) => {
    apiStdout += String(chunk);
  });
  apiProcess.stderr?.on("data", (chunk) => {
    apiStderr += String(chunk);
  });
  await waitForServer();

  const signup = await fetch(`${apiUrl}/api/v1/users/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userName: "Integration Tester",
      email: `it-${Date.now()}@example.com`,
      password: "test-password-123",
      confirmPassword: "test-password-123",
    }),
  });
  const signupJson: any = await signup.json();
  assert.equal(signup.status, 201, `Signup failed: ${JSON.stringify(signupJson)}`);
  authToken = signupJson.token;
  userId = signupJson.data.user._id;
});

beforeEach(async () => {
  await documents().deleteMany({});
  clearUploadDir();
});

afterEach(async () => {
  await forceStopWorkers();
});

after(async () => {
  if (apiProcess && apiProcess.exitCode === null) {
    apiProcess.kill();
  }
  try {
    await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("scenario 1: uploaded PDF reaches Ready with extracted text", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "valid.pdf",
    buildValidPdf("Hello Study Buddy"),
    "application/pdf",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;
  assert.equal(json.data.document.status, "Processing");
  assert.ok(path.isAbsolute(json.data.document.path));
  assert.ok(json.data.document.path.startsWith(uploadDir));

  const worker = startWorker();
  await waitForWorkerStarted(worker);
  const doc = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.status === "Ready" ? current : null;
  }, "PDF document to become Ready");
  assert.match(String(doc.extractedText), /Hello Study Buddy/);
});

test("scenario 2: uploaded DOCX reaches Ready with extracted text", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "valid.docx",
    buildValidDocx("Hello DOCX Buddy"),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;

  const worker = startWorker();
  await waitForWorkerStarted(worker);
  const doc = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.status === "Ready" ? current : null;
  }, "DOCX document to become Ready");
  assert.match(String(doc.extractedText), /Hello DOCX Buddy/);
});

test("scenario 3: unsupported .doc fails immediately without retries", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "legacy.doc",
    Buffer.from("not a supported document"),
    "application/octet-stream",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;

  const worker = startWorker({
    MAX_PROCESSING_ATTEMPTS: "3",
    RETRY_BACKOFF_MS: "200",
  });
  await waitForWorkerStarted(worker);
  const failed = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.status === "Failed" ? current : null;
  }, "unsupported document to become Failed");
  assert.equal(failed.processingError, "UNSUPPORTED_FILE_TYPE");
  assert.equal(failed.attempts, 1);
  assert.equal(failed.lockedAt, null);
  assert.ok(failed.processedAt instanceof Date);

  await sleep(500);
  const after = await getDoc(id);
  assert.equal(after?.attempts, 1);
  assert.equal(after?.status, "Failed");
});

test("scenario 4: corrupted PDF failure handling schedules retry (parser cleanup covered in extractText.test.ts)", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "corrupt.pdf",
    Buffer.from("this is not a valid pdf"),
    "application/pdf",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;

  const worker = startWorker({
    RETRY_BACKOFF_MS: "1000",
    MAX_PROCESSING_ATTEMPTS: "3",
  });
  await waitForWorkerStarted(worker);
  const doc = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.attempts === 1 && current?.nextAttemptAt
      ? current
      : null;
  }, "corrupted PDF attempt to fail and schedule retry");
  assert.equal(doc.status, "Processing");
  assert.equal(doc.processingError, null);
  assert.equal(doc.lockedAt, null);
  assert.ok(new Date(doc.nextAttemptAt).getTime() > Date.now());
});

test("scenario 5: transient extraction failure retries only after backoff", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "transient.pdf",
    Buffer.from("corrupt pdf fixture"),
    "application/pdf",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;

  const worker = startWorker({
    RETRY_BACKOFF_MS: "1500",
    MAX_PROCESSING_ATTEMPTS: "3",
    WORKER_POLL_INTERVAL_MS: "50",
  });
  await waitForWorkerStarted(worker);
  const firstFailure = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.attempts === 1 && current?.nextAttemptAt
      ? current
      : null;
  }, "first transient failure");
  const retryAt = new Date(firstFailure.nextAttemptAt).getTime();
  assert.ok(retryAt > Date.now(), "nextAttemptAt should be in the future");

  await sleep(700);
  const duringBackoff = await getDoc(id);
  assert.equal(duringBackoff?.attempts, 1);
  assert.equal(duringBackoff?.status, "Processing");

  const secondAttemptAt = Date.now();
  await waitFor(async () => {
    const current = await getDoc(id);
    return current?.attempts === 2 ? current : null;
  }, "second attempt after backoff", 6000, 30);
  assert.ok(
    Date.now() >= retryAt - 150,
    `Retry happened too early: ${secondAttemptAt} vs ${retryAt}`,
  );
});

test("scenario 6: transient failures eventually become Failed after max attempts", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "exhaust.pdf",
    Buffer.from("still a corrupt pdf"),
    "application/pdf",
  );
  assert.equal(status, 200);
  const id = json.data.document._id as string;

  const worker = startWorker({
    RETRY_BACKOFF_MS: "250",
    MAX_PROCESSING_ATTEMPTS: "3",
    WORKER_POLL_INTERVAL_MS: "40",
  });
  await waitForWorkerStarted(worker);
  const failed = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.status === "Failed" ? current : null;
  }, "document to exhaust attempts", 15000);
  assert.equal(failed.attempts, 3);
  assert.equal(failed.processingError, "EXTRACTION_FAILED");
  assert.equal(failed.lockedAt, null);
  assert.equal(failed.nextAttemptAt, null);
  assert.ok(failed.processedAt instanceof Date);
});

test("scenario 7: legacy Processing document without attempts is processed", { timeout: 30000 }, async () => {
  const filename = "legacy-upload.pdf";
  fs.writeFileSync(
    path.join(uploadDir, filename),
    buildValidPdf("Legacy Processing Document"),
  );
  const now = new Date();
  const _id = new mongoose.Types.ObjectId();
  await documents().insertOne({
    _id,
    user: new mongoose.Types.ObjectId(userId),
    title: "Legacy document",
    originalName: filename,
    path: `uploads/${filename}`,
    extractedText: "",
    status: "Processing",
    createdAt: now,
    updatedAt: now,
    __v: 0,
  });

  const worker = startWorker();
  await waitForWorkerStarted(worker);
  const doc = await waitFor(async () => {
    const current = await getDoc(_id);
    return current?.status === "Ready" ? current : null;
  }, "legacy document to become Ready");
  assert.match(String(doc.extractedText), /Legacy Processing Document/);
  assert.equal(doc.attempts, 1);
  assert.equal(doc.lockedAt, null);
  assert.equal(doc.processingError, null);
});

test("scenario 8: worker stop while document pending, then restart recovers it", { timeout: 40000 }, async () => {
  const filename = "pending.pdf";
  fs.writeFileSync(
    path.join(uploadDir, filename),
    buildValidPdf("Pending After Restart"),
  );
  const id = await seedDocument({
    path: path.join(uploadDir, filename),
    status: "Processing",
    attempts: 0,
    lockedAt: null,
    nextAttemptAt: new Date(Date.now() + 1500),
  });

  const firstWorker = startWorker({}, { launcher: true });
  await waitForWorkerStarted(firstWorker);
  await sleep(400);
  const whileRunning = await getDoc(id);
  assert.equal(whileRunning?.status, "Processing");
  assert.equal(whileRunning?.attempts, 0);

  const exitResult = await gracefulStopWorker(firstWorker);
  assert.equal(exitResult.code, 0);
  assert.match(firstWorker.stdout(), /Received SIGTERM/);
  assert.match(firstWorker.stdout(), /Document worker stopped/);
  const afterStop = await getDoc(id);
  assert.equal(afterStop?.status, "Processing");
  assert.equal(afterStop?.attempts, 0);

  await documents().updateOne(
    { _id: id },
    { $set: { nextAttemptAt: null, lockedAt: null } },
  );
  const secondWorker = startWorker();
  await waitForWorkerStarted(secondWorker);
  const ready = await waitFor(async () => {
    const current = await getDoc(id);
    return current?.status === "Ready" ? current : null;
  }, "pending document to be recovered after restart");
  assert.match(String(ready.extractedText), /Pending After Restart/);
  assert.equal(ready.attempts, 1);
});

test("scenario 9: SIGTERM during active extraction finishes current job, claims no other job, disconnects and exits", { timeout: 90000 }, async () => {
  const bigFilename = "big.docx";
  const smallFilename = "small.pdf";
  // Large XML comment keeps parsing slow enough to interrupt with SIGTERM
  // while the extracted text stays tiny (well under MongoDB's 16 MB limit).
  fs.writeFileSync(
    path.join(uploadDir, bigFilename),
    buildValidDocx("study big document", 25_000_000),
  );
  fs.writeFileSync(
    path.join(uploadDir, smallFilename),
    buildValidPdf("Second Pending Document"),
  );
  const older = new Date(Date.now() - 2000);
  const newer = new Date(Date.now() - 1000);
  const bigId = await seedDocument({
    title: "Big active job",
    originalName: bigFilename,
    path: path.join(uploadDir, bigFilename),
    status: "Processing",
    attempts: 0,
    lockedAt: null,
    nextAttemptAt: null,
    createdAt: older,
    updatedAt: older,
  });
  const smallId = await seedDocument({
    title: "Second job",
    originalName: smallFilename,
    path: path.join(uploadDir, smallFilename),
    status: "Processing",
    attempts: 0,
    lockedAt: null,
    nextAttemptAt: null,
    createdAt: newer,
    updatedAt: newer,
  });

  const worker = startWorker({ WORKER_POLL_INTERVAL_MS: "100" }, { launcher: true });
  await waitForWorkerStarted(worker);

  await waitFor(async () => {
    const big = await getDoc(bigId);
    return big?.attempts === 1 && big?.lockedAt ? big : null;
  }, "big document to be claimed", 15000, 10);

  const exitResult = await gracefulStopWorker(worker, "SIGTERM", 60000);
  assert.equal(exitResult.code, 0, `stdout=${worker.stdout()} stderr=${worker.stderr()}`);
  assert.match(worker.stdout(), /Received SIGTERM/);
  assert.match(worker.stdout(), /Document worker stopped/);

  const big = await getDoc(bigId);
  assert.equal(big?.status, "Ready", `stdout=${worker.stdout()} stderr=${worker.stderr()}`);
  assert.match(String(big?.extractedText), /study/);

  const small = await getDoc(smallId);
  assert.equal(small?.status, "Processing");
  assert.equal(small?.attempts, 0);
  assert.equal(small?.lockedAt, null);
});

test("scenario 10: internal processing fields are absent from API upload responses", { timeout: 30000 }, async () => {
  const { status, json } = await upload(
    "public-fields.pdf",
    buildValidPdf("Public Response Check"),
    "application/pdf",
  );
  assert.equal(status, 200);
  const document = json.data.document;
  for (const field of [
    "lockedAt",
    "attempts",
    "nextAttemptAt",
    "processingError",
    "processedAt",
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(document, field),
      false,
      `${field} must not be exposed`,
    );
  }
  assert.equal(JSON.stringify(json).includes("processingError"), false);
});
