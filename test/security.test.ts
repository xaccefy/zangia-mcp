import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { redactSecrets, sanitizeMessage } from "../src/tools/shared.js";
import { expandHome, loadConfig, normalizeApiBase } from "../src/zangia/client.js";
import { htmlToText } from "../src/zangia/format.js";

test("normalizeApiBase only allows HTTPS or loopback HTTP", () => {
  assert.equal(normalizeApiBase("https://hr-api.zangia.mn/api/"), "https://hr-api.zangia.mn/api");
  assert.equal(normalizeApiBase("http://127.0.0.1:8080/api"), "http://127.0.0.1:8080/api");
  assert.equal(normalizeApiBase("http://localhost:3000/api"), "http://localhost:3000/api");
  assert.throws(() => normalizeApiBase("http://example.com/api"), /must use https/);
  assert.throws(() => normalizeApiBase("https://user:pass@example.com/api"), /must not contain credentials/);
  assert.throws(() => normalizeApiBase("not a url"), /valid URL/);
});

test("loadConfig expands ~ for session and upload paths", () => {
  const config = loadConfig({
    ZANGIA_SESSION_FILE: "~/zangia/session.json",
    ZANGIA_UPLOAD_DIR: "~/zangia/uploads",
    ZANGIA_API_BASE: "https://hr-api.zangia.mn/api",
  });
  assert.equal(config.sessionFile, join(homedir(), "zangia/session.json"));
  assert.equal(config.uploadDir, join(homedir(), "zangia/uploads"));
  assert.equal(expandHome("~"), homedir());
  assert.equal(expandHome("/absolute/path"), "/absolute/path");
});

test("redactSecrets strips credential-looking keys at any depth", () => {
  const input = {
    token: "a",
    old_token: "b",
    nested: { accessToken: "c", password: "d", passwordConfirmation: "e", keep: "ok" },
    list: [{ authorization: "Bearer x", cookie: "y", value: 1 }],
  };
  assert.deepEqual(redactSecrets(input), {
    nested: { keep: "ok" },
    list: [{ value: 1 }],
  });
});

test("sanitizeMessage bounds length and removes control characters", () => {
  const message = sanitizeMessage("  hello\nworld\u0000  " + "x".repeat(600), 20);
  assert.equal(message.length, 21);
  assert.ok(message.startsWith("hello world"));
  assert.ok(message.endsWith("…"));
});

test("htmlToText strips entity-encoded scripts and tags", () => {
  assert.equal(
    htmlToText("&lt;script&gt;alert(1)&lt;/script&gt;&lt;p&gt;Hello &amp; welcome&lt;/p&gt;"),
    "Hello & welcome",
  );
  assert.equal(htmlToText('<img src=x onerror="alert(1)">Safe'), "Safe");
  assert.equal(htmlToText("&lt;b&gt;bold&lt;/b&gt;"), "bold");
});

test("htmlToText bounds oversized/unclosed script input", () => {
  const started = Date.now();
  const output = htmlToText("<script>" + "x".repeat(300_000));
  assert.equal(output, "");
  assert.ok(Date.now() - started < 1000);
});
