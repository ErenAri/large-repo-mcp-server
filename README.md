# Large Repo MCP Server

Stdio-based MCP server designed as a standard toolkit for large and complex repositories.

## Guarantees

- Fast search via `rg` with strict caps.
- 200 KB max response payload.
- 15 second `rg` timeout.
- Path confinement to repo root with symlink escape protection.
- Allowlisted command execution (`rg` only, `shell: false`).
- Structured logs to `stderr` only.

## Supported Clients (First-Class)

- Codex CLI
- Claude Desktop

## Requirements

- Node.js 18+
- `rg` (ripgrep) on `PATH`

Verify ripgrep:

```bash
rg --version
```

Install ripgrep:

- macOS: `brew install ripgrep`
- Ubuntu/Debian: `sudo apt-get install ripgrep`
- Fedora: `sudo dnf install ripgrep`
- Windows: `winget install BurntSushi.ripgrep.MSVC`

## Install

```bash
npm install
npm run build
```

## Run

```bash
npm start
```

Default repo root behavior:

- If `REPO_ROOT` is unset, repo root is current working directory (`process.cwd()`).
- Set `REPO_ROOT` to override explicitly.

PowerShell:

```powershell
$env:REPO_ROOT = "C:\absolute\path\to\repo"
npm start
```

## MCP Configuration

### Codex (Global)

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.large_repo_mcp]
command = "node"
args = ["C:/absolute/path/to/mcp/dist/server.js"]
startup_timeout_sec = 30

[mcp_servers.large_repo_mcp.env]
REPO_ROOT = "."
```

### Codex (Project-Local)

Add to `.codex/config.toml` in a project:

```toml
[mcp_servers.large_repo_mcp]
command = "node"
args = ["C:/absolute/path/to/mcp/dist/server.js"]
startup_timeout_sec = 30

[mcp_servers.large_repo_mcp.env]
REPO_ROOT = "."
```

### Claude Desktop

Add to Claude Desktop MCP config:

```json
{
  "mcpServers": {
    "large_repo_mcp": {
      "command": "node",
      "args": ["C:/absolute/path/to/mcp/dist/server.js"],
      "env": {
        "REPO_ROOT": "C:/absolute/path/to/target-repo"
      }
    }
  }
}
```

## Environment Variables

- `REPO_ROOT` (optional): repository root. Defaults to current working directory.
- `LARGE_REPO_MCP_LOG_LEVEL` (optional): `error`, `warn`, `info`, or `debug`. Default: `error`.
- `LARGE_REPO_MCP_DEBUG=1` (optional): shortcut to force debug logging.

## Tools

### `project_search_rg`

Inputs:

- `pattern` (string, required)
- `globs` (string[], optional, max 50)
- `maxMatches` (integer, optional, 1..500, default 100)

Output includes:

- `repoRoot`, `pattern`, `maxMatches`, `timeoutMs`
- `returned`, `timedOut`, `truncated`, `truncateReason`, `matches`
- `serverVersion`, `durationMs`

### `symbol_search`

Inputs:

- `symbol` (string, required)
- `maxMatches` (integer, optional, 1..500, default 100)

Behavior:

- Uses exact word-boundary matching.
- Auto-detects TypeScript vs Python once per process and caches result.

Output includes:

- `repoRoot`, `symbol`, `projectType`, `matchMode`, `maxMatches`, `timeoutMs`
- `returned`, `timedOut`, `truncated`, `truncateReason`, `matches`
- `serverVersion`, `durationMs`

### `read_range`

Inputs:

- `path` (relative path, required)
- `startLine` (integer, required)
- `endLine` (integer, required)

Behavior:

- Max 500 lines per call.
- Path must resolve inside repo root.

Output includes:

- `path`, `startLine`, `endLine`, `requestedLines`, `returnedLines`
- `truncated`, `truncateReason`, `lines`
- `serverVersion`, `durationMs`

### `list_files`

Inputs:

- `globs` (string[], optional, max 50)
- `maxResults` (integer, optional, 1..500, default 500)

Output includes:

- `repoRoot`, `returned`, `maxResults`, `timeoutMs`
- `timedOut`, `truncated`, `truncateReason`, `files`
- `serverVersion`, `durationMs`

## Dev Workflow

```bash
npm run typecheck
npm test
```

## Troubleshooting

- `rg` not found:
  - install ripgrep and ensure it is on `PATH`.
- `Request exceeds 1048576 bytes`:
  - split large requests; max inbound JSON-RPC frame body is 1 MB.
- `truncated: true`:
  - increase `maxMatches`/`maxResults` (up to bounds), narrow your query, or add globs.
