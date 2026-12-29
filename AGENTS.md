# AGENTS.md

## Project vision

Study Buddy is an AI-powered personal study assistant. Students upload study material (PDF/DOCX), ask questions about it, and receive answers grounded in their own documents instead of generic AI responses. Long-term flow: upload -> extract text -> chunk -> embed -> store vectors -> embed question -> vector similarity search -> retrieve relevant chunks -> generate grounded LLM answer, with follow-up conversation context and source citations.

This repo is currently an **early-stage backend only**. Most of the RAG/chat pipeline is planned, not implemented. Do not treat models or routes as evidence that a feature works.

## Verified tech stack

- Node.js, TypeScript (ESM, `"type": "module"`), Express 5, Mongoose 9, MongoDB
- Auth: `bcrypt`, `jsonwebtoken`
- File upload: `multer` (disk storage)
- Text extraction: `mammoth` (DOCX), `pdf-parse` v2 (PDF)
- `morgan` is installed but currently commented out in `src/server.ts`
- `dotenv` (used via `import "dotenv/config"` in `src/server.ts`)
- Dev/build: `tsx`, `typescript` v7
- No embedding model, LLM SDK, vector search config, validation library, test framework, linter, or CI exists in the repo

## Implementation status

### Implemented (verified in code)
- `GET /health` -> `{ status: "ok" }`
- User signup (`POST /api/v1/users/signup`): checks password/confirmPassword match, creates user, hashes password with bcrypt cost 12 (pre-save hook), returns JWT + user (password stripped)
- User login (`POST /api/v1/users/login`): email/password lookup, `password` is `select: false` and must be explicitly selected (`.select("+password")`)
- `protect` middleware: requires `Authorization: Bearer <jwt>`, verifies JWT, loads user by `payload.id` onto `req.user`, rejects missing user
- `GET /api/v1/users/me` (protected): returns `req.user`
- Document upload (`POST /api/v1/upload/`, protected, multipart field `file`): saves file to the absolute `UPLOAD_DIR` (`uploads/` under cwd by default, gitignored), creates `Document` owned by `req.user` with `title` (body `title` or filename before first dot), `originalName`, absolute `path`, `status: "Processing"`, returns document immediately without extracting text
- Background document worker (`src/worker.ts` + `src/services/documentProcessor.ts`, run separately via `npm run worker:dev` / `npm run worker`): polls MongoDB for `Processing` documents, atomically claims one via `lockedAt`/`attempts`, extracts text, sets `Ready` + `extractedText` on success; permanent failures (`FILE_MISSING`, `EMPTY_EXTRACTED_TEXT`, `UNSUPPORTED_FILE_TYPE`) go straight to `Failed`, transient failures retry with `nextAttemptAt` backoff up to `MAX_PROCESSING_ATTEMPTS`; stale locks expire after `PROCESSING_LOCK_MS`; internal job fields hidden from JSON responses; SIGINT/SIGTERM finish current job then disconnect Mongoose
- `AppError` + `catchAsync` + `errorHandler` pattern; Express 5 catch-all `/{*any}` returns 404 `AppError`; unknown errors return generic 500
- Mongoose models: `User` (userName, email unique lowercase, password, timestamps), `Document` (user ref, title, originalName, path, extractedText, status enum `Processing|Ready|Failed`, job fields `attempts`, `lockedAt`, `nextAttemptAt`, `processingError`, `processedAt`, timestamps), `Chunk` (document ref, text, embedding `number[]`, chunkIndex, timestamps)

### Partially implemented / incomplete
- Text extraction supports only `.pdf` (via `new PDFParse({ url })` -> `getText()` -> `destroy()`) and `.docx`; `.doc` passes upload filter but the worker marks it `Failed` (`UNSUPPORTED_FILE_TYPE`). Failed documents are not deleted from disk automatically
- No document status/read endpoint yet: clients only see `Processing` in the upload response and cannot poll for completion
- `Chunk` model is defined but never used anywhere (no chunking, embedding, or storage logic)
- Auth user/document ownership: only `createDocument` sets `user`; there are no document read/list/delete routes and no query yet enforces ownership
- Login response nests user under `data.returnedUser`; signup returns `data.user` (inconsistent)
- `env.ts` declares typed env, but `server.ts` and `db.ts` still read `process.env` directly (e.g. `PORT`, `DB_CONNECTION_STRING`)
- `morgan` logging is commented out; old commented-out error-handler/JWT/server code remains in several files

### Planned (not implemented)
- Chunking documents, embedding generation, vector storage/similarity search (intended: MongoDB Atlas Vector Search — not configured in repo)
- Asking questions about materials, grounded LLM answer generation
- Follow-up questions with conversation context, source/section references
- Document management endpoints (list, inspect, delete)
- `MODE=dev|prod` behavior and error-response shaping

## Architecture and relationships

- Entrypoint `src/server.ts`: initializes Express, connects MongoDB, starts listening only after successful connection (`connectDB` exits process on failure), mounts routers, then 404 + error handler. Routes are registered outside the connect promise (synchronous mount, fine).
- Worker entrypoint `src/worker.ts`: loads dotenv, connects MongoDB, polls for `Processing` documents, runs `failExhaustedDocuments()` + `processNextDocument()`, stops accepting new work on SIGINT/SIGTERM. Requires the worker process to be running separately from the API for documents to finish processing.
- Route layout:
  - `/api/v1/users` -> `Routes/userRouter.ts` (signup, login, me)
  - `/api/v1` -> `Routes/documentRouter.ts` (upload at `POST /upload/`)
- Relationships: `User 1—* Document 1—* Chunk`; `Document.user` and `Chunk.document` are ObjectId refs.
- Request flow: route -> `protect` -> multer `upload` -> controller wrapped in `catchAsync` -> errors as `AppError` -> central `errorHandler`.
- Request augmentation: `src/common/GlobalTypes/express.d.ts` adds optional `Express.Request.user`; controllers use `req.user!` after `protect`. `src/common/` holds request-body/JWT/controller types and global types.
- `src/config/`: `env.ts` (required env validation, throws if missing), `db.ts` (mongoose connect).
- `src/utils/`: `catchasync.ts`, `appError.ts`, `extractText.ts`.
- `src/services/`: `documentProcessor.ts` (atomic claim/finalize/retry logic).

## Repository structure

```
src/
  server.ts              # API entrypoint, middleware, route mounting
  worker.ts              # background document-processing worker entrypoint
  services/              # documentProcessor.ts (claim/extract/finalize)
  config/                # env.ts, db.ts
  Controllers/           # authController.ts, documentController.ts
  Routes/                # userRouter.ts, documentRouter.ts
  middleWares/           # authMiddleware.ts, upload.ts, errorHandler.ts
  models/                # User.ts, Document.ts, Chunk.ts
  common/                # request/JWT types, async controller type, GlobalTypes/express.d.ts
  utils/                 # appError.ts, catchasync.ts, extractText.ts
uploads/                 # runtime uploaded files (gitignored)
dist/                    # compiled output (gitignored; do not edit)
```

Note non-standard directory casing: `Controllers/`, `Routes/`, `middleWares/`.

## Commands and setup

- `npm run dev` — `tsx watch src/server.ts`
- `npm run build` — `tsc` -> `dist/` (needed before `npm start`, which runs `node dist/server.js`, and `npm run worker`, which runs `node dist/worker.js`)
- `npm run worker:dev` — run worker from TS with watch (`tsx watch src/worker.ts`)
- `npx tsc --noEmit` — typecheck
- No test/lint/format scripts exist; do not claim tests pass (none exist) or invent tooling without asking.
- Copy `.env.example` to `.env`: `DB_CONNECTION_STRING`, `JWT_SECRET`, `JWT_EXPIRATION` required; `PORT` defaults to 3000. Worker tunables: `WORKER_POLL_INTERVAL_MS` (2000), `PROCESSING_LOCK_MS` (300000), `MAX_PROCESSING_ATTEMPTS` (3), `RETRY_BACKOFF_MS` (30000), `UPLOAD_DIR` (`uploads`, resolved to an absolute path shared by API and worker). Server exits if MongoDB connection fails.
- `uploads/` is created automatically at API startup (multer module load); `UPLOAD_DIR` changes its absolute location.

## Conventions and gotchas

- ESM + `module: nodenext` + `verbatimModuleSyntax`: every relative import uses a `.js` extension even from `.ts`, and type-only imports use `import type`.
- Extra strict TS options: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`.
- Directory casing matters for imports: `documentRouter.ts` must import `../Controllers/documentController.js` (lowercase `d`) to match the actual file and pass `tsc`.
- Upload filter (`middleWares/upload.ts`): field `file`, 10 MB limit, extension regex `/\.(pdf|docx?)$/i`, allowed MIME types `application/pdf`, DOCX MIME, `application/octet-stream`. Mismatch returns `AppError("INVALID_FILE_TYPE", 400)`.
- Document extraction runs in the worker (not the upload request). `extractText` (`utils/extractText.ts`) is the single extraction implementation (PDFParse `destroy()` in `finally`); the processor calls it after checking file readability using `resolveStoredFilePath` (`config/paths.ts`; absolute stored paths or legacy relative paths resolved under `uploadsDir`). Missing file -> `FILE_MISSING`, empty text -> `EMPTY_EXTRACTED_TEXT`, unsupported type -> `UNSUPPORTED_FILE_TYPE` (all permanent -> `Failed` immediately), other errors -> `EXTRACTION_FAILED` (retried with `nextAttemptAt` backoff until `MAX_PROCESSING_ATTEMPTS`, then `Failed`). Legacy `Processing` docs without `attempts` are claimable as attempts=0. Finalize updates are conditional on the claim's `lockedAt` to avoid stale-write races; exhausted docs whose final-attempt worker crashed are swept to `Failed` after lock expiry. `processingError`, `lockedAt`, `attempts`, `nextAttemptAt`, `processedAt` are stripped from document JSON via schema `toJSON`.
- `AppError(message, statusCode)` sets `status` (`fail` for 4xx) and `isOperational`; `errorHandler` only formats `AppError` instances, everything else becomes generic 500.
- Auth convention: JWT payload `{ id, userName }` (`common/jwtPayload.ts`); protected routes rely on `protect`; bcrypt pre-save hook skips rehashing if password unmodified.
- Password field never returned in responses (stripped via destructuring / `select: false`).
- `express.json()` is global; no cookies/session auth yet (cookie code is commented out).
- Hardcoded secrets/DB values must come from `.env`; never commit `.env`.
- `dist/` and `uploads/` are gitignored; edit only `src/`.

## Guidelines for AI coding agents

- Always inspect existing code before modifying it.
- Follow the established architecture and conventions (Controllers/Routes/middleWares/models/common/utils, `catchAsync` + `AppError`).
- Prefer simple, maintainable solutions; avoid unnecessary dependencies, premature abstractions, and large rewrites of working code.
- Do not modify unrelated files. Do not implement planned features unless explicitly asked.
- Do not silently ignore errors; validate inputs and handle errors appropriately.
- Consider authentication and resource ownership in every relevant endpoint (users must only access their own documents/chunks/conversations).
- Add or update tests for changed functionality when a test setup exists; never claim tests pass unless actually executed.
- Explain important architectural decisions. Ask for clarification before major architectural changes, schema changes, or introducing significant dependencies.
