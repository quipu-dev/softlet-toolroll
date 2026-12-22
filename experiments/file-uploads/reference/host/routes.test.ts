import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileStore } from "../core/files.ts";
import { downloadReply, listReply, uploadReply } from "./routes.ts";

let root: string | undefined;

function store() {
  root = mkdtempSync(join(tmpdir(), "cell-files-routes-"));
  const cellRoot = join(root, "cell");
  return createFileStore({ cellRoot, dataDir: join(cellRoot, "data") });
}

async function* body(data: Buffer): AsyncIterable<Buffer> {
  yield data;
}

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

test("uploadReply streams bytes and answers with the file reference", async () => {
  const files = store();
  const data = Buffer.from("route bytes");
  const reply = await uploadReply(files, body(data), { name: "a b.wav", mediaType: "audio/wav" });
  assert.equal(reply.kind, "json");
  if (reply.kind !== "json" || reply.status !== 200) throw new Error("expected json");
  const file = (reply.body as { file: { address: string; name: string; bytes: number; path: string } }).file;
  assert.match(file.address, /^sha256:[0-9a-f]{64}$/);
  assert.equal(file.name, "a b.wav");
  assert.equal(file.bytes, data.length);
  assert.ok(file.path.startsWith("data/uploads/"));
  const tooBig = await uploadReply(files, body(Buffer.alloc(8)), { name: "x" }, 4);
  assert.deepEqual(tooBig, { kind: "error", status: 413, error: "file_too_large" });
  files.close();
});

test("listReply searches by name and hash and rejects a bad limit", async () => {
  const files = store();
  const data = Buffer.from("listable");
  const upload = await uploadReply(files, body(data), { name: "walkthrough.txt", mediaType: "text/plain" });
  if (upload.kind !== "json") throw new Error("upload failed");
  const address = (upload.body as { file: { address: string } }).file.address;
  const byName = listReply(files, { q: "walk" });
  if (byName.kind !== "json") throw new Error("list failed");
  assert.equal((byName.body as { total: number }).total, 1);
  const byHash = listReply(files, { q: address.slice(7, 17) });
  if (byHash.kind !== "json") throw new Error("list failed");
  assert.equal((byHash.body as { total: number }).total, 1);
  assert.deepEqual(listReply(files, { limit: "0" }), { kind: "error", status: 400, error: "invalid_limit" });
  assert.deepEqual(listReply(files, { limit: "abc" }), { kind: "error", status: 400, error: "invalid_limit" });
  files.close();
});

test("downloadReply answers with attachment headers and works from the address alone", async () => {
  const files = store();
  const upload = await uploadReply(files, body(Buffer.from("download me")), { name: "下载 我.bin" });
  if (upload.kind !== "json") throw new Error("upload failed");
  const file = (upload.body as { file: { address: string; path: string } }).file;
  const withName = downloadReply(files, { address: file.address, name: "下载 我.bin" });
  assert.equal(withName.kind, "download");
  if (withName.kind !== "download") throw new Error("expected download");
  assert.ok(withName.headers["content-disposition"]?.startsWith("attachment; filename*=UTF-8''") === true);
  assert.ok(withName.headers["content-disposition"]?.includes("UTF-8''"));
  const byAddress = downloadReply(files, { address: file.address });
  assert.equal(byAddress.kind, "download");
  assert.deepEqual(downloadReply(files, { address: "sha256:" + "0".repeat(64) }), {
    kind: "error",
    status: 404,
    error: "not_found"
  });
  files.close();
});
