#!/usr/bin/env node

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

type JsonRpcId = string | number | null;

type JsonRpcError = {
  code: number;
  message: string;
  data?: unknown;
};

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
};

type SearchMatch = {
  path: string;
  line: number;
  column: number;
  text: string;
  submatches: Array<{
    start: number;
    end: number;
    text: string;
  }>;
};

type ProjectKind = "typescript" | "python";
type LogLevel = "error" | "warn" | "info" | "debug";
type TruncateReason = "match_limit" | "result_limit" | "byte_limit" | "timeout" | null;

const SERVER_NAME = "large-repo-mcp";
export const SERVER_VERSION = "1.1.0";
const PROTOCOL_VERSION = "2024-11-05";
const REPO_ROOT = path.resolve(process.env.REPO_ROOT ?? process.cwd());
const REAL_REPO_ROOT_PROMISE = fsp.realpath(REPO_ROOT).catch(() => REPO_ROOT);

const MAX_OUTPUT_BYTES = 200 * 1024;
const MAX_MATCHES_MIN = 1;
const MAX_MATCHES_MAX = 500;
const DEFAULT_MAX_MATCHES = 100;
const MAX_READ_LINES = 500;
const MAX_LIST_RESULTS = 500;
const DEFAULT_LIST_RESULTS = 500;
const RG_TIMEOUT_MS = 15_000;
export const REQUEST_MAX_BYTES = 1 * 1024 * 1024;
const SAFE_RESPONSE_MARGIN_BYTES = 4 * 1024;
const CONTENT_BUDGET_BYTES = MAX_OUTPUT_BYTES - SAFE_RESPONSE_MARGIN_BYTES;

const EXCLUDED_DIRS = [".git", "node_modules", "dist", "build", "coverage"];
const PYTHON_VENV_DIRS = [".venv", "venv", "env", "ENV"];
const PYTHON_PROJECT_FILES = [
  "pyproject.toml",
  "requirements.txt",
  "setup.py",
  "setup.cfg",
  "Pipfile",
  "manage.py"
];
const ALLOWED_COMMANDS = new Set(["rg"]);
const activeChildren = new Set<ReturnType<typeof spawn>>();
const LOG_LEVEL_ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
};
const ACTIVE_LOG_LEVEL = resolveLogLevelFromEnv(process.env);

const TOOL_DEFINITIONS = [
  {
    name: "project_search_rg",
    description:
      "Search the repository with ripgrep. Supports optional glob filters and bounded results.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: {
          type: "string",
          minLength: 1
        },
        globs: {
          type: "array",
          items: { type: "string" },
          maxItems: 50
        },
        maxMatches: {
          type: "integer",
          minimum: MAX_MATCHES_MIN,
          maximum: MAX_MATCHES_MAX,
          default: DEFAULT_MAX_MATCHES
        }
      },
      required: ["pattern"],
      additionalProperties: false
    }
  },
  {
    name: "read_range",
    description:
      "Read a specific file line range within the repo root. Maximum 500 lines per call.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          minLength: 1
        },
        startLine: {
          type: "integer",
          minimum: 1
        },
        endLine: {
          type: "integer",
          minimum: 1
        }
      },
      required: ["path", "startLine", "endLine"],
      additionalProperties: false
    }
  },
  {
    name: "list_files",
    description:
      "List repository files via ripgrep --files with optional glob filters and bounded output.",
    inputSchema: {
      type: "object",
      properties: {
        globs: {
          type: "array",
          items: { type: "string" },
          maxItems: 50
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_RESULTS,
          default: DEFAULT_LIST_RESULTS
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "symbol_search",
    description:
      "Search for an exact symbol using ripgrep word boundaries. Uses TypeScript or Python mode based on project detection.",
    inputSchema: {
      type: "object",
      properties: {
        symbol: {
          type: "string",
          minLength: 1
        },
        maxMatches: {
          type: "integer",
          minimum: MAX_MATCHES_MIN,
          maximum: MAX_MATCHES_MAX,
          default: DEFAULT_MAX_MATCHES
        }
      },
      required: ["symbol"],
      additionalProperties: false
    }
  }
];

function resolveLogLevelFromEnv(env: NodeJS.ProcessEnv): LogLevel {
  if (env.LARGE_REPO_MCP_DEBUG === "1") {
    return "debug";
  }
  const configured = env.LARGE_REPO_MCP_LOG_LEVEL;
  if (configured === "error" || configured === "warn" || configured === "info" || configured === "debug") {
    return configured;
  }
  return "error";
}

function log(level: LogLevel, event: string, details: Record<string, unknown> = {}): void {
  if (LOG_LEVEL_ORDER[level] > LOG_LEVEL_ORDER[ACTIVE_LOG_LEVEL]) {
    return;
  }
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...details
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
}

function addToolMetadata<T extends Record<string, unknown>>(result: T, startedAtMs: number): T {
  return {
    ...result,
    serverVersion: SERVER_VERSION,
    durationMs: Date.now() - startedAtMs
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fieldName: string): string {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  if (value.length === 0) {
    throw new Error(`${fieldName} must not be empty`);
  }
  if (value.includes("\u0000")) {
    throw new Error(`${fieldName} must not contain null bytes`);
  }
  return value;
}

function asOptionalStringArray(value: unknown, fieldName: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array of strings`);
  }
  if (value.length > 50) {
    throw new Error(`${fieldName} supports at most 50 entries`);
  }
  const parsed: string[] = [];
  for (const entry of value) {
    const str = asString(entry, `${fieldName}[]`);
    parsed.push(str);
  }
  return parsed;
}

function asIntegerInRange(
  value: unknown,
  fieldName: string,
  minimum: number,
  maximum: number,
  defaultValue: number
): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error(`${fieldName} must be an integer`);
  }
  if (value < minimum || value > maximum) {
    throw new Error(`${fieldName} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function responseTooLargeError(id: JsonRpcId): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code: -32001,
      message: `Response exceeded ${MAX_OUTPUT_BYTES} bytes`
    }
  };
}

function writeFrame(payload: string): void {
  const length = Buffer.byteLength(payload, "utf8");
  process.stdout.write(`Content-Length: ${length}\r\n\r\n${payload}`);
}

function sendResponse(response: JsonRpcResponse): void {
  let payload = JSON.stringify(response);
  if (Buffer.byteLength(payload, "utf8") > MAX_OUTPUT_BYTES) {
    payload = JSON.stringify(responseTooLargeError(response.id));
  }
  writeFrame(payload);
}

function sendError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
  sendResponse({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      data
    }
  });
}

function normalizePathForOutput(p: string): string {
  return p.replace(/\\/g, "/");
}

export function isWithinRoot(candidatePath: string, rootPath: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootPath);
  if (resolvedCandidate === resolvedRoot) {
    return true;
  }
  const rootWithSep = resolvedRoot.endsWith(path.sep)
    ? resolvedRoot
    : `${resolvedRoot}${path.sep}`;
  return resolvedCandidate.startsWith(rootWithSep);
}

async function resolveSafeRepoPath(userPath: string): Promise<{ absolute: string; relative: string }> {
  if (path.isAbsolute(userPath)) {
    throw new Error("path must be relative to the repository root");
  }

  const joined = path.resolve(REPO_ROOT, userPath);
  if (!isWithinRoot(joined, REPO_ROOT)) {
    throw new Error("path escapes repository root");
  }

  let realPath: string;
  try {
    realPath = await fsp.realpath(joined);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      throw new Error("file does not exist");
    }
    throw error;
  }

  const realRoot = await REAL_REPO_ROOT_PROMISE;
  if (!isWithinRoot(realPath, realRoot)) {
    throw new Error("resolved path escapes repository root");
  }

  const rel = path.relative(realRoot, realPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("resolved path escapes repository root");
  }

  return {
    absolute: realPath,
    relative: normalizePathForOutput(rel)
  };
}

function excludedGlobArgs(extraExcludedDirs: string[] = []): string[] {
  const args: string[] = [];
  const seen = new Set<string>();
  for (const dir of [...EXCLUDED_DIRS, ...extraExcludedDirs]) {
    if (seen.has(dir)) {
      continue;
    }
    seen.add(dir);
    args.push("--glob", `!${dir}/**`);
    args.push("--glob", `!**/${dir}/**`);
  }
  return args;
}

function spawnAllowed(command: string, args: string[]) {
  if (!ALLOWED_COMMANDS.has(command)) {
    throw new Error(`Command '${command}' is not allowed`);
  }
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  activeChildren.add(child);
  child.on("close", () => {
    activeChildren.delete(child);
  });
  return child;
}

type BoundedCollectionState = {
  bytes: number;
  truncated: boolean;
  truncateReason: TruncateReason;
  timedOut: boolean;
};

function createBoundedState(): BoundedCollectionState {
  return {
    bytes: 2,
    truncated: false,
    truncateReason: null,
    timedOut: false
  };
}

function boundedPush<T extends object>(
  items: T[],
  item: T,
  state: BoundedCollectionState
): boolean {
  const estimated = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
  if (state.bytes + estimated > CONTENT_BUDGET_BYTES) {
    state.truncated = true;
    state.truncateReason = state.truncateReason ?? "byte_limit";
    return false;
  }
  items.push(item);
  state.bytes += estimated;
  return true;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

async function pathExists(absolutePath: string): Promise<boolean> {
  try {
    await fsp.access(absolutePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function hasAnyFiles(globs: string[], extraExcludedDirs: string[] = []): Promise<boolean> {
  const args = ["--files", "--hidden"];
  for (const glob of globs) {
    args.push("--glob", glob);
  }
  args.push(...excludedGlobArgs(extraExcludedDirs));

  const child = spawnAllowed("rg", args);
  let foundAny = false;

  const stopChild = (): void => {
    if (!child.killed) {
      child.kill();
    }
  };

  const timeout = setTimeout(() => {
    stopChild();
  }, 2_000);

  return await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.length > 0) {
        foundAny = true;
        stopChild();
      }
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on("close", () => {
      clearTimeout(timeout);
      resolve(foundAny);
    });
  });
}

let cachedProjectKind: ProjectKind | null = null;
let projectKindDetectionPromise: Promise<ProjectKind> | null = null;

async function detectProjectKind(): Promise<ProjectKind> {
  const hasTsconfig = await pathExists(path.join(REPO_ROOT, "tsconfig.json"));
  if (hasTsconfig) {
    return "typescript";
  }

  const hasPythonProjectFile = (
    await Promise.all(PYTHON_PROJECT_FILES.map((file) => pathExists(path.join(REPO_ROOT, file))))
  ).some(Boolean);
  const hasPackageJson = await pathExists(path.join(REPO_ROOT, "package.json"));

  if (hasPythonProjectFile && !hasPackageJson) {
    return "python";
  }
  if (hasPackageJson && !hasPythonProjectFile) {
    return "typescript";
  }

  try {
    const [hasTsFiles, hasPyFiles] = await Promise.all([
      hasAnyFiles(["*.ts", "*.tsx"]),
      hasAnyFiles(["*.py"], PYTHON_VENV_DIRS)
    ]);
    if (hasPyFiles && !hasTsFiles) {
      return "python";
    }
    if (hasTsFiles && !hasPyFiles) {
      return "typescript";
    }
    if (hasPythonProjectFile) {
      return "python";
    }
  } catch {
    if (hasPythonProjectFile) {
      return "python";
    }
  }

  return "typescript";
}

async function getProjectKind(): Promise<ProjectKind> {
  if (cachedProjectKind !== null) {
    return cachedProjectKind;
  }
  if (projectKindDetectionPromise !== null) {
    return projectKindDetectionPromise;
  }

  projectKindDetectionPromise = detectProjectKind()
    .then((kind) => {
      cachedProjectKind = kind;
      return kind;
    })
    .finally(() => {
      projectKindDetectionPromise = null;
    });
  return projectKindDetectionPromise;
}

async function runRgJsonSearch(args: string[], maxMatches: number): Promise<{
  returned: number;
  timedOut: boolean;
  truncated: boolean;
  truncateReason: "match_limit" | "result_limit" | "byte_limit" | "timeout" | null;
  matches: SearchMatch[];
}> {
  const child = spawnAllowed("rg", args);
  const matches: SearchMatch[] = [];
  const state = createBoundedState();
  let stderr = "";
  let stdoutRemainder = "";
  let completedByLimit = false;

  const stopChild = (): void => {
    if (!child.killed) {
      child.kill();
    }
  };

  const timeout = setTimeout(() => {
    state.timedOut = true;
    state.truncated = true;
    state.truncateReason = state.truncateReason ?? "timeout";
    stopChild();
  }, RG_TIMEOUT_MS);

  const processJsonLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }

    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!isObject(event) || event.type !== "match" || !isObject(event.data)) {
      return;
    }

    if (matches.length >= maxMatches) {
      state.truncated = true;
      state.truncateReason = state.truncateReason ?? "match_limit";
      completedByLimit = true;
      stopChild();
      return;
    }

    const data = event.data;
    const rawPath =
      isObject(data.path) && typeof data.path.text === "string" ? data.path.text : "";
    const lineNumber = typeof data.line_number === "number" && Number.isInteger(data.line_number)
      ? data.line_number
      : 0;
    const lineText =
      isObject(data.lines) && typeof data.lines.text === "string"
        ? data.lines.text.replace(/\r?\n$/, "")
        : "";
    const rawSubmatches = Array.isArray(data.submatches) ? data.submatches : [];
    const submatches = rawSubmatches.map((submatch) => {
      const sub = isObject(submatch) ? submatch : {};
      const start = typeof sub.start === "number" && Number.isInteger(sub.start) ? sub.start : 0;
      const end = typeof sub.end === "number" && Number.isInteger(sub.end) ? sub.end : 0;
      const text =
        isObject(sub.match) && typeof sub.match.text === "string" ? sub.match.text : "";
      return { start, end, text };
    });
    const firstColumn = submatches.length > 0 ? submatches[0].start + 1 : 1;

    const match: SearchMatch = {
      path: normalizePathForOutput(rawPath),
      line: lineNumber,
      column: firstColumn,
      text: lineText,
      submatches
    };

    if (!boundedPush(matches, match, state)) {
      completedByLimit = true;
      stopChild();
    }
  };

  return await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutRemainder += chunk.toString("utf8");
      let newlineIndex = stdoutRemainder.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutRemainder.slice(0, newlineIndex);
        stdoutRemainder = stdoutRemainder.slice(newlineIndex + 1);
        processJsonLine(line);
        newlineIndex = stdoutRemainder.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const next = chunk.toString("utf8");
      if (Buffer.byteLength(stderr, "utf8") < 8 * 1024) {
        stderr += next;
      }
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);

      if (stdoutRemainder.length > 0) {
        processJsonLine(stdoutRemainder);
      }

      const acceptable = code === 0 || code === 1 || completedByLimit || state.timedOut;
      if (!acceptable) {
        reject(new Error(stderr.trim() || `rg exited with code ${String(code)}`));
        return;
      }

      resolve({
        returned: matches.length,
        timedOut: state.timedOut,
        truncated: state.truncated,
        truncateReason: state.truncateReason,
        matches
      });
    });
  });
}

async function projectSearchRg(rawArgs: unknown): Promise<unknown> {
  const startedAtMs = Date.now();
  if (!isObject(rawArgs)) {
    throw new Error("arguments must be an object");
  }

  const pattern = asString(rawArgs.pattern, "pattern");
  const globs = asOptionalStringArray(rawArgs.globs, "globs");
  const maxMatches = asIntegerInRange(
    rawArgs.maxMatches,
    "maxMatches",
    MAX_MATCHES_MIN,
    MAX_MATCHES_MAX,
    DEFAULT_MAX_MATCHES
  );

  const args = [
    "--json",
    "--line-number",
    "--column",
    "--color",
    "never",
    "--hidden"
  ];

  for (const glob of globs) {
    args.push("--glob", glob);
  }
  args.push(...excludedGlobArgs());
  args.push("--", pattern, ".");

  const searchResult = await runRgJsonSearch(args, maxMatches);
  return addToolMetadata(
    {
      repoRoot: normalizePathForOutput(REPO_ROOT),
      pattern,
      maxMatches,
      timeoutMs: RG_TIMEOUT_MS,
      ...searchResult
    },
    startedAtMs
  );
}

async function symbolSearch(rawArgs: unknown): Promise<unknown> {
  const startedAtMs = Date.now();
  if (!isObject(rawArgs)) {
    throw new Error("arguments must be an object");
  }

  const symbol = asString(rawArgs.symbol, "symbol");
  const maxMatches = asIntegerInRange(
    rawArgs.maxMatches,
    "maxMatches",
    MAX_MATCHES_MIN,
    MAX_MATCHES_MAX,
    DEFAULT_MAX_MATCHES
  );

  const projectKind = await getProjectKind();
  const symbolPattern = `\\b${escapeRegexLiteral(symbol)}\\b`;
  const args = [
    "--json",
    "--line-number",
    "--column",
    "--color",
    "never",
    "--hidden",
    "--pcre2"
  ];

  if (projectKind === "typescript") {
    args.push("--type-add", "tsx:*.tsx");
    args.push("--type", "ts", "--type", "tsx");
    args.push(...excludedGlobArgs());
  } else {
    args.push("--type", "py");
    args.push(...excludedGlobArgs(PYTHON_VENV_DIRS));
  }

  args.push("--", symbolPattern, ".");

  let searchResult;
  try {
    searchResult = await runRgJsonSearch(args, maxMatches);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/pcre2/i.test(message)) {
      throw new Error(
        "symbol_search requires ripgrep compiled with PCRE2 support. " +
        "Install a PCRE2-enabled build of ripgrep (e.g. `brew install ripgrep` or `cargo install ripgrep --features pcre2`)."
      );
    }
    throw error;
  }
  return addToolMetadata(
    {
      repoRoot: normalizePathForOutput(REPO_ROOT),
      symbol,
      projectType: projectKind,
      matchMode: "word_boundary_exact",
      maxMatches,
      timeoutMs: RG_TIMEOUT_MS,
      ...searchResult
    },
    startedAtMs
  );
}

async function listFiles(rawArgs: unknown): Promise<unknown> {
  const startedAtMs = Date.now();
  if (!isObject(rawArgs) && rawArgs !== undefined) {
    throw new Error("arguments must be an object");
  }
  const argsObj = isObject(rawArgs) ? rawArgs : {};
  const globs = asOptionalStringArray(argsObj.globs, "globs");
  const maxResults = asIntegerInRange(
    argsObj.maxResults,
    "maxResults",
    1,
    MAX_LIST_RESULTS,
    DEFAULT_LIST_RESULTS
  );

  const args = ["--files", "--hidden"];
  for (const glob of globs) {
    args.push("--glob", glob);
  }
  args.push(...excludedGlobArgs());

  const child = spawnAllowed("rg", args);
  const files: Array<{ path: string }> = [];
  const state = createBoundedState();
  let stderr = "";
  let stdoutRemainder = "";
  let completedByLimit = false;

  const stopChild = (): void => {
    if (!child.killed) {
      child.kill();
    }
  };

  const timeout = setTimeout(() => {
    state.timedOut = true;
    state.truncated = true;
    state.truncateReason = state.truncateReason ?? "timeout";
    stopChild();
  }, RG_TIMEOUT_MS);

  const processFileLine = (line: string): void => {
    const filePath = line.trim();
    if (filePath.length === 0) {
      return;
    }

    if (files.length >= maxResults) {
      state.truncated = true;
      state.truncateReason = state.truncateReason ?? "result_limit";
      completedByLimit = true;
      stopChild();
      return;
    }

    const entry = { path: normalizePathForOutput(filePath) };
    if (!boundedPush(files, entry, state)) {
      completedByLimit = true;
      stopChild();
      return;
    }
  };

  const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutRemainder += chunk.toString("utf8");
      let newlineIndex = stdoutRemainder.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = stdoutRemainder.slice(0, newlineIndex);
        stdoutRemainder = stdoutRemainder.slice(newlineIndex + 1);
        processFileLine(line);
        newlineIndex = stdoutRemainder.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const next = chunk.toString("utf8");
      if (Buffer.byteLength(stderr, "utf8") < 8 * 1024) {
        stderr += next;
      }
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (stdoutRemainder.length > 0) {
        processFileLine(stdoutRemainder);
      }

      const acceptable = code === 0 || code === 1 || completedByLimit || state.timedOut;
      if (!acceptable) {
        reject(new Error(stderr.trim() || `rg exited with code ${String(code)}`));
        return;
      }

      resolve({
        repoRoot: normalizePathForOutput(REPO_ROOT),
        returned: files.length,
        maxResults,
        timeoutMs: RG_TIMEOUT_MS,
        timedOut: state.timedOut,
        truncated: state.truncated,
        truncateReason: state.truncateReason,
        files: files.map((f) => f.path)
      });
    });
  });
  return addToolMetadata(result, startedAtMs);
}

async function readRange(rawArgs: unknown): Promise<unknown> {
  const startedAtMs = Date.now();
  if (!isObject(rawArgs)) {
    throw new Error("arguments must be an object");
  }

  const requestedPath = asString(rawArgs.path, "path");
  const startLine = asIntegerInRange(
    rawArgs.startLine,
    "startLine",
    1,
    Number.MAX_SAFE_INTEGER,
    1
  );
  const endLine = asIntegerInRange(
    rawArgs.endLine,
    "endLine",
    1,
    Number.MAX_SAFE_INTEGER,
    startLine
  );

  if (endLine < startLine) {
    throw new Error("endLine must be greater than or equal to startLine");
  }
  const requestedCount = endLine - startLine + 1;
  if (requestedCount > MAX_READ_LINES) {
    throw new Error(`read_range supports at most ${MAX_READ_LINES} lines per call`);
  }

  const safePath = await resolveSafeRepoPath(requestedPath);
  const stat = await fsp.stat(safePath.absolute);
  if (!stat.isFile()) {
    throw new Error("path must resolve to a regular file");
  }

  const stream = fs.createReadStream(safePath.absolute, { encoding: "utf8" });
  const rl = readline.createInterface({
    input: stream,
    crlfDelay: Infinity
  });

  const lines: Array<{ line: number; text: string }> = [];
  const state = createBoundedState();
  let currentLine = 0;

  try {
    for await (const line of rl) {
      currentLine += 1;
      if (currentLine < startLine) {
        continue;
      }
      if (currentLine > endLine) {
        break;
      }
      const entry = { line: currentLine, text: line };
      if (!boundedPush(lines, entry, state)) {
        break;
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return addToolMetadata(
    {
      path: safePath.relative,
      startLine,
      endLine,
      requestedLines: requestedCount,
      returnedLines: lines.length,
      truncated: state.truncated,
      truncateReason: state.truncateReason,
      lines
    },
    startedAtMs
  );
}

async function callTool(name: string, args: unknown): Promise<unknown> {
  if (name === "project_search_rg") {
    return projectSearchRg(args);
  }
  if (name === "symbol_search") {
    return symbolSearch(args);
  }
  if (name === "read_range") {
    return readRange(args);
  }
  if (name === "list_files") {
    return listFiles(args);
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handleRequest(request: JsonRpcRequest): Promise<unknown> {
  const method = request.method;
  if (typeof method !== "string" || method.length === 0) {
    throw Object.assign(new Error("Invalid method"), { code: -32600 });
  }
  log("debug", "request_received", { method });

  if (method === "initialize") {
    return {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {
        tools: {}
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION
      }
    };
  }

  if (method === "notifications/initialized") {
    log("info", "client_initialized");
    return {};
  }

  if (method === "ping") {
    return {};
  }

  if (method === "tools/list") {
    return { tools: TOOL_DEFINITIONS };
  }

  if (method === "tools/call") {
    if (!isObject(request.params)) {
      throw Object.assign(new Error("tools/call params must be an object"), { code: -32602 });
    }
    const toolName = asString(request.params.name, "name");
    if (
      Object.prototype.hasOwnProperty.call(request.params, "arguments")
      && request.params.arguments !== undefined
      && !isObject(request.params.arguments)
    ) {
      throw Object.assign(new Error("arguments must be an object when provided"), { code: -32602 });
    }
    const toolArgs = isObject(request.params.arguments) ? request.params.arguments : {};
    const startedAtMs = Date.now();
    log("info", "tool_call_started", { tool: toolName });

    try {
      const result = await callTool(toolName, toolArgs);
      const text = JSON.stringify(result);
      log("info", "tool_call_succeeded", {
        tool: toolName,
        durationMs: Date.now() - startedAtMs
      });
      return {
        content: [{ type: "text", text }],
        isError: false
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log("warn", "tool_call_failed", {
        tool: toolName,
        durationMs: Date.now() - startedAtMs,
        message
      });
      return {
        content: [{ type: "text", text: message }],
        isError: true
      };
    }
  }

  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

let incomingBuffer = Buffer.alloc(0);
let incomingChunks: Buffer[] = [];
let processing = false;
let pendingProcess = false;
let endOfInput = false;
let serverStarted = false;

export function parseContentLength(headers: string): number | null {
  const lines = headers.split("\r\n");
  for (const line of lines) {
    const separator = line.indexOf(":");
    if (separator === -1) {
      continue;
    }
    const key = line.slice(0, separator).trim().toLowerCase();
    if (key !== "content-length") {
      continue;
    }
    const value = Number.parseInt(line.slice(separator + 1).trim(), 10);
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    return value;
  }
  return null;
}

async function processBody(body: string): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    log("warn", "request_parse_failed");
    sendError(null, -32700, "Parse error");
    return;
  }

  if (!isObject(message)) {
    log("warn", "request_invalid");
    sendError(null, -32600, "Invalid Request");
    return;
  }

  const request: JsonRpcRequest = message;
  const id: JsonRpcId = request.id ?? null;
  const isNotification = request.id === undefined;

  try {
    const result = await handleRequest(request);
    if (!isNotification) {
      sendResponse({
        jsonrpc: "2.0",
        id,
        result
      });
    }
  } catch (error) {
    if (isNotification) {
      return;
    }
    const err = error as { code?: number; message?: string };
    const code = typeof err.code === "number" ? err.code : -32603;
    const messageText =
      typeof err.message === "string" && err.message.length > 0
        ? err.message
        : "Internal error";
    log("error", "request_failed", {
      code,
      message: messageText
    });
    sendError(id, code, messageText);
  }
}

function consolidateIncomingBuffer(): void {
  if (incomingChunks.length === 0) {
    return;
  }
  incomingBuffer = incomingBuffer.length > 0
    ? Buffer.concat([incomingBuffer, ...incomingChunks])
    : Buffer.concat(incomingChunks);
  incomingChunks = [];
}

async function processIncomingBuffer(): Promise<void> {
  consolidateIncomingBuffer();
  while (true) {
    const headerEnd = incomingBuffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      return;
    }

    const headerBytes = incomingBuffer.slice(0, headerEnd);
    const headers = headerBytes.toString("utf8");
    const contentLength = parseContentLength(headers);
    if (contentLength === null) {
      log("warn", "request_rejected", { reason: "invalid_content_length" });
      // Unknown body length means we cannot safely resynchronize the stream; drop buffered bytes.
      incomingBuffer = Buffer.alloc(0);
      sendError(null, -32600, "Missing or invalid Content-Length");
      return;
    }

    const totalFrameLength = headerEnd + 4 + contentLength;
    if (contentLength > REQUEST_MAX_BYTES) {
      if (incomingBuffer.length < totalFrameLength) {
        return;
      }
      incomingBuffer = incomingBuffer.slice(totalFrameLength);
      log("warn", "request_rejected", {
        reason: "request_too_large",
        contentLength,
        maxBytes: REQUEST_MAX_BYTES
      });
      sendError(null, -32600, `Request exceeds ${REQUEST_MAX_BYTES} bytes`);
      continue;
    }

    if (incomingBuffer.length < totalFrameLength) {
      return;
    }

    const bodyBuffer = incomingBuffer.slice(headerEnd + 4, totalFrameLength);
    incomingBuffer = incomingBuffer.slice(totalFrameLength);
    await processBody(bodyBuffer.toString("utf8"));
  }
}

async function scheduleProcess(): Promise<void> {
  if (processing) {
    pendingProcess = true;
    return;
  }

  processing = true;
  try {
    do {
      pendingProcess = false;
      await processIncomingBuffer();
    } while (pendingProcess);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log("error", "processing_failed", { message });
    sendError(null, -32603, message);
  } finally {
    processing = false;
    if (endOfInput && incomingBuffer.length === 0 && incomingChunks.length === 0) {
      process.exit(0);
    }
  }
}

export function startServer(): void {
  if (serverStarted) {
    return;
  }
  serverStarted = true;
  log("info", "server_started", {
    server: SERVER_NAME,
    version: SERVER_VERSION,
    repoRoot: normalizePathForOutput(REPO_ROOT),
    logLevel: ACTIVE_LOG_LEVEL
  });

  process.stdin.on("data", (chunk: Buffer) => {
    incomingChunks.push(chunk);
    void scheduleProcess();
  });

  process.stdin.on("end", () => {
    endOfInput = true;
    void scheduleProcess();
  });

  process.stdin.on("error", (error) => {
    log("error", "stdin_error", {
      message: error instanceof Error ? error.message : String(error)
    });
    process.exit(1);
  });

  const killActiveChildren = (): void => {
    for (const child of activeChildren) {
      if (!child.killed) {
        child.kill();
      }
    }
  };

  process.on("exit", killActiveChildren);
  process.on("SIGTERM", () => {
    killActiveChildren();
    process.exit(0);
  });
  process.on("SIGINT", () => {
    killActiveChildren();
    process.exit(0);
  });
}

if (require.main === module) {
  startServer();
}
