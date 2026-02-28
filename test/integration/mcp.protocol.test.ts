import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";

import { REQUEST_MAX_BYTES } from "../../server";

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
};

type ToolCallResult = {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
};

class McpProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer = Buffer.alloc(0);
  private stderrBuffer = "";

  constructor(repoRoot: string) {
    const serverEntry = path.resolve(process.cwd(), "dist", "server.js");
    this.child = spawn(process.execPath, [serverEntry], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        REPO_ROOT: repoRoot,
        LARGE_REPO_MCP_LOG_LEVEL: "error"
      },
      stdio: ["pipe", "pipe", "pipe"]
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuffer = Buffer.concat([this.stdoutBuffer, chunk]);
    });
    this.child.stderr.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(this.stderrBuffer, "utf8") < 32 * 1024) {
        this.stderrBuffer += chunk.toString("utf8");
      }
    });
  }

  async close(): Promise<void> {
    if (this.child.exitCode !== null) {
      return;
    }
    this.child.stdin.end();
    const endBy = Date.now() + 2_000;
    while (this.child.exitCode === null && Date.now() < endBy) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (this.child.exitCode === null) {
      this.child.kill();
    }
  }

  writeFrame(body: string): void {
    const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
    this.child.stdin.write(header);
    this.child.stdin.write(body);
  }

  writeRaw(raw: string | Buffer): void {
    this.child.stdin.write(raw);
  }

  async sendRequest(id: number, method: string, params?: unknown): Promise<JsonRpcMessage> {
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params === undefined ? {} : { params })
    });
    this.writeFrame(message);
    return this.readMessage();
  }

  async readMessage(timeoutMs = 5_000): Promise<JsonRpcMessage> {
    const endBy = Date.now() + timeoutMs;

    while (Date.now() < endBy) {
      const parsed = this.tryParseMessage();
      if (parsed !== null) {
        return parsed;
      }
      if (this.child.exitCode !== null) {
        throw new Error(`server exited unexpectedly. stderr=${this.stderrBuffer}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    throw new Error(`timed out waiting for response. stderr=${this.stderrBuffer}`);
  }

  private tryParseMessage(): JsonRpcMessage | null {
    const headerEnd = this.stdoutBuffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      return null;
    }

    const headerText = this.stdoutBuffer.slice(0, headerEnd).toString("utf8");
    const match = /content-length:\s*(\d+)/i.exec(headerText);
    if (!match) {
      throw new Error(`missing Content-Length in server response headers: ${headerText}`);
    }
    const contentLength = Number.parseInt(match[1], 10);
    const totalLength = headerEnd + 4 + contentLength;
    if (this.stdoutBuffer.length < totalLength) {
      return null;
    }

    const body = this.stdoutBuffer.slice(headerEnd + 4, totalLength).toString("utf8");
    this.stdoutBuffer = this.stdoutBuffer.slice(totalLength);
    return JSON.parse(body) as JsonRpcMessage;
  }
}

async function createFixtureRepo(): Promise<string> {
  const repoRoot = await mkdtemp(path.join(os.tmpdir(), "large-repo-mcp-"));
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(path.join(repoRoot, "node_modules", "ignored"), { recursive: true });
  await mkdir(path.join(repoRoot, "build"), { recursive: true });

  await writeFile(
    path.join(repoRoot, "src", "main.ts"),
    [
      "export function targetSymbol() {",
      "  return 1;",
      "}",
      "const targetSymbolExtra = 2;"
    ].join("\n"),
    "utf8"
  );
  await writeFile(path.join(repoRoot, "src", "helper.ts"), "export const helper = true;\n", "utf8");
  await writeFile(path.join(repoRoot, "README.md"), "line1\nline2\nline3\nline4\n", "utf8");
  await writeFile(path.join(repoRoot, "node_modules", "ignored", "leak.ts"), "targetSymbol\n", "utf8");

  return repoRoot;
}

async function callTool(
  client: McpProcess,
  id: number,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ payload: unknown; isError: boolean }> {
  const rpc = await client.sendRequest(id, "tools/call", {
    name,
    arguments: args
  });

  assert.ok(rpc.result, "expected tools/call result");
  const result = rpc.result as ToolCallResult;
  assert.ok(Array.isArray(result.content), "expected content array");
  assert.equal(typeof result.isError, "boolean");
  assert.equal(result.content[0]?.type, "text");
  const text = result.content[0]?.text ?? "";
  let payload: unknown = {};
  if (text.length > 0) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  return { payload, isError: result.isError };
}

test("protocol: initialize and tools/list succeed", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    const init = await client.sendRequest(1, "initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init.error, undefined);
    assert.ok(init.result);

    const tools = await client.sendRequest(2, "tools/list");
    assert.equal(tools.error, undefined);
    assert.ok(tools.result);
    const definitions = (tools.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    assert.deepEqual(definitions.sort(), ["list_files", "project_search_rg", "read_range", "symbol_search"]);
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("protocol: oversized request is rejected and stream remains usable", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    const oversizedBody = "x".repeat(REQUEST_MAX_BYTES + 1);
    const header = `Content-Length: ${Buffer.byteLength(oversizedBody, "utf8")}\r\n\r\n`;
    client.writeRaw(header);
    client.writeRaw(oversizedBody);

    const tooLarge = await client.readMessage();
    assert.ok(tooLarge.error);
    assert.equal(tooLarge.error?.code, -32600);
    assert.match(tooLarge.error?.message ?? "", /Request exceeds/);

    const ping = await client.sendRequest(3, "ping");
    assert.equal(ping.error, undefined);
    assert.deepEqual(ping.result, {});
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("protocol: invalid headers return error and next request still works", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    client.writeRaw("X-Not-Content-Length: 123\r\n\r\n{}");
    const invalid = await client.readMessage();
    assert.ok(invalid.error);
    assert.equal(invalid.error?.code, -32600);

    const ping = await client.sendRequest(4, "ping");
    assert.equal(ping.error, undefined);
    assert.deepEqual(ping.result, {});
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("tools: symbol_search uses exact word-boundary matching", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    const { payload, isError } = await callTool(client, 10, "symbol_search", {
      symbol: "targetSymbol",
      maxMatches: 20
    });

    assert.equal(isError, false);
    const result = payload as {
      projectType: string;
      matches: Array<{ path: string; text: string }>;
      serverVersion: string;
      durationMs: number;
    };
    assert.equal(result.projectType, "typescript");
    assert.ok(result.matches.length > 0);
    assert.ok(result.matches.every((m) => m.path.endsWith(".ts")));
    assert.ok(result.matches.every((m) => /\btargetSymbol\b/.test(m.text)));
    assert.equal(typeof result.serverVersion, "string");
    assert.equal(typeof result.durationMs, "number");
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("tools: list_files excludes ignored directories", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    const { payload, isError } = await callTool(client, 11, "list_files", { maxResults: 50 });
    assert.equal(isError, false);
    const result = payload as { files: string[] };
    assert.ok(result.files.includes("src/main.ts"));
    assert.ok(!result.files.includes("node_modules/ignored/leak.ts"));
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});

test("tools: read_range enforces path confinement and returns valid ranges", async () => {
  const repoRoot = await createFixtureRepo();
  const client = new McpProcess(repoRoot);

  try {
    const valid = await callTool(client, 12, "read_range", {
      path: "README.md",
      startLine: 2,
      endLine: 3
    });
    assert.equal(valid.isError, false);
    const validPayload = valid.payload as { returnedLines: number; lines: Array<{ text: string }> };
    assert.equal(validPayload.returnedLines, 2);
    assert.deepEqual(validPayload.lines.map((line) => line.text), ["line2", "line3"]);

    const escaped = await callTool(client, 13, "read_range", {
      path: "../README.md",
      startLine: 1,
      endLine: 1
    });
    assert.equal(escaped.isError, true);
    assert.match(String(escaped.payload), /(escapes repository root|path must be relative)/);
  } finally {
    await client.close();
    await rm(repoRoot, { recursive: true, force: true });
  }
});
