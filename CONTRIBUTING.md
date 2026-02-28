# Contributing

## Prerequisites

- Node.js 18+
- ripgrep (`rg`) installed and available on `PATH`

## Setup

```bash
npm install
```

## Local Validation

```bash
npm run typecheck
npm test
```

## Project Structure

- `server.ts`: MCP server implementation.
- `test/unit`: unit tests.
- `test/integration`: protocol and tool integration tests.

## Release Checklist

1. Update `CHANGELOG.md`.
2. Run:
   - `npm run typecheck`
   - `npm test`
3. Bump `package.json` version using SemVer.
4. Build release artifacts (`npm run build`).

## Versioning Policy

- Patch: backward-compatible fixes.
- Minor: additive features/fields without breaking existing contracts.
- Major: breaking changes to tool schemas/behavior.
