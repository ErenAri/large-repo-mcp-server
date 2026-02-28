# Changelog

## 1.1.1 - 2026-02-28

- Updated README content and packaging docs.
- Added lint/format tooling (`eslint`, `prettier`) and npm scripts.
- Improved server process lifecycle handling by tracking/killing active child processes on shutdown.
- Improved stdin framing buffer handling by batching incoming chunks before parsing.
- Added a clearer `symbol_search` error message when ripgrep lacks PCRE2 support.

## 1.1.0 - 2026-02-28

- Standardized packaging for compiled runtime (`node dist/server.js`) and CLI bin `large-repo-mcp`.
- Added structured `stderr` logging with configurable log level.
- Added per-process project type detection cache for `symbol_search`.
- Added response metadata fields to all tools: `serverVersion`, `durationMs`.
- Hardened JSON-RPC frame processing for oversized requests to avoid stream desync.
- Refactored startup into `startServer()` with `require.main` guard to enable direct test imports.
- Added test suite:
  - unit tests for parser/path helpers
  - protocol integration tests (initialize, tools/list, oversized frame handling, invalid header handling)
  - integration tests for `symbol_search`, `list_files`, and `read_range`.
- Updated documentation for global/project MCP configuration (Codex + Claude Desktop).
- Added CI workflow with typecheck and tests.
