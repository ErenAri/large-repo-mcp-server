import assert from "node:assert/strict";
import test from "node:test";
import * as path from "node:path";

import { isWithinRoot, parseContentLength } from "../../server";

test("parseContentLength returns numeric value for valid header", () => {
  const headers = "Content-Type: application/json\r\nContent-Length: 42\r\n";
  assert.equal(parseContentLength(headers), 42);
});

test("parseContentLength returns null when missing or invalid", () => {
  assert.equal(parseContentLength("Content-Type: application/json\r\n"), null);
  assert.equal(parseContentLength("Content-Length: -1\r\n"), null);
  assert.equal(parseContentLength("Content-Length: not-a-number\r\n"), null);
});

test("isWithinRoot accepts nested paths and rejects sibling prefixes", () => {
  const root = path.resolve(path.join(process.cwd(), "example-root"));
  const nested = path.join(root, "src", "index.ts");
  const siblingPrefix = `${root}-sibling`;

  assert.equal(isWithinRoot(root, root), true);
  assert.equal(isWithinRoot(nested, root), true);
  assert.equal(isWithinRoot(siblingPrefix, root), false);
});
