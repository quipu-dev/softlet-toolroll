import test from "node:test";
import assert from "node:assert/strict";
import { fileDownloadUrl, fileReferenceText, formatBytes } from "./file-view.ts";

test("formats sizes compactly", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(237), "237 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3.0 MB");
});

test("copies the upload-block entry as JSON with the fields the model sees", () => {
  const text = fileReferenceText({
    name: "特性 音频.wav",
    mediaType: "audio/wav",
    bytes: 24,
    address: `sha256:${"a".repeat(64)}`,
    path: `data/uploads/aa/${"a".repeat(64)}/特性 音频.wav`
  });
  const parsed = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed), ["name", "mediaType", "bytes", "address", "path"]);
  assert.equal(parsed.name, "特性 音频.wav");
  assert.equal(parsed.mediaType, "audio/wav");
});

test("builds an encoded download url", () => {
  const url = fileDownloadUrl({ address: `sha256:${"b".repeat(64)}`, name: "a b.wav" });
  assert.ok(url.includes("/api/file?"));
  assert.ok(url.includes("name=a+b.wav"));
  assert.ok(url.includes(encodeURIComponent(`sha256:${"b".repeat(64)}`)));
});
