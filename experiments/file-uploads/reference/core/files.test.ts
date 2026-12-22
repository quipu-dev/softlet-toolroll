import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFileStore,
  fileRefsOf,
  parseUploadBlock,
  renderUploadBlock,
  safeFileName,
  shardOf
} from "./files.ts";

let root: string | undefined;

function store() {
  root = mkdtempSync(join(tmpdir(), "cell-files-"));
  const cellRoot = join(root, "cell");
  return { files: createFileStore({ cellRoot, dataDir: join(cellRoot, "data") }), cellRoot };
}

async function* chunks(data: Buffer): AsyncIterable<Buffer> {
  // Two chunks: the store must hash and write across boundaries.
  yield data.subarray(0, Math.floor(data.length / 2));
  yield data.subarray(Math.floor(data.length / 2));
}

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

test("stores the exact bytes under a content address and shards by the first two hex digits", async () => {
  const { files } = store();
  const data = Buffer.from("hello raw upload\n");
  const ref = await files.upload(chunks(data), { name: "a b.wav", mediaType: "audio/wav" });
  const hex = ref.address.slice("sha256:".length);
  assert.match(ref.address, /^sha256:[0-9a-f]{64}$/);
  assert.equal(shardOf(hex), hex.slice(0, 2));
  assert.ok(files.read(ref.address).equals(data));
  assert.equal(files.has(ref.address), true);
  assert.equal(files.size(ref.address), data.length);
  assert.ok(files.objectPath(ref.address).includes(join("files", hex.slice(0, 2), hex)));
  assert.equal(ref.name, "a b.wav");
  assert.equal(ref.mediaType, "audio/wav");
  assert.equal(ref.bytes, data.length);
  const extracted = join(root ?? "", "cell", ...ref.path.split("/"));
  assert.ok(readFileSync(extracted).equals(data));
  assert.ok(extracted.includes(join("uploads", hex.slice(0, 2), hex, "a b.wav")));
  files.close();
});

test("keeps one object for identical bytes whatever the display name", async () => {
  const { files } = store();
  const data = Buffer.from("same bytes");
  const first = await files.upload(chunks(data), { name: "one.txt" });
  const second = await files.upload(chunks(data), { name: "two.txt" });
  assert.equal(second.address, first.address);
  assert.notEqual(second.path, first.path);
  const hex = first.address.slice("sha256:".length);
  assert.deepEqual(readdirSync(join(root ?? "", "cell", "data", "files", hex.slice(0, 2))), [hex]);
  files.close();
});

test("removes a partial upload when it exceeds the limit", async () => {
  const { files } = store();
  await assert.rejects(files.upload(chunks(Buffer.alloc(64, 1)), { name: "big.bin", limit: 32 }), /file_too_large/);
  assert.deepEqual(readdirSync(join(root ?? "", "cell", "data", "files", ".tmp")), []);
  files.close();
});

test("remembers the name and media type by address after the extraction copy is gone", async () => {
  const { files } = store();
  const data = Buffer.from("catalog bytes");
  const ref = await files.upload(chunks(data), { name: "note.md", mediaType: "text/markdown" });
  rmSync(join(root ?? "", "cell", ...ref.path.split("/")));
  const recovered = files.resolve({ address: ref.address });
  assert.deepEqual(recovered, {
    address: ref.address,
    name: "note.md",
    mediaType: "text/markdown",
    bytes: data.length,
    path: ref.path
  });
  assert.ok(readFileSync(join(root ?? "", "cell", ...ref.path.split("/"))).equals(data));
  assert.equal(files.resolve({ address: "sha256:" + "0".repeat(64), name: "x" }), undefined);
  files.close();
});

test("keeps one row per (address, name) and lists them newest first with search", async () => {
  const { files } = store();
  const data = Buffer.from("same bytes two names");
  const first = await files.upload(chunks(data), { name: "one.txt", mediaType: "text/plain" });
  const second = await files.upload(chunks(data), { name: "two.txt", mediaType: "text/plain" });
  assert.equal(second.address, first.address);
  const all = files.query();
  assert.equal(all.total, 2);
  assert.deepEqual(all.files.map((file) => file.name).sort(), ["one.txt", "two.txt"]);
  const byName = files.query("TWO");
  assert.equal(byName.total, 1);
  assert.equal(byName.files[0]?.name, "two.txt");
  assert.equal(byName.files[0]?.address, first.address);
  assert.equal(byName.files[0]?.available, true);
  const byHash = files.query(first.address.slice("sha256:".length, "sha256:".length + 12));
  assert.equal(byHash.total, 2);
  assert.equal(files.query("no-such-file").total, 0);
  // Same pair again updates the declaration instead of adding a row.
  await files.upload(chunks(data), { name: "one.txt", mediaType: "application/x-custom" });
  assert.equal(files.query().total, 2);
  assert.equal(files.query("one").files[0]?.mediaType, "application/x-custom");
  // An object removed from disk is reported as unavailable, not silently dropped.
  const objectFile = join(root ?? "", "cell", "data", "files", first.address.slice(7, 9), first.address.slice(7));
  rmSync(objectFile);
  assert.equal(files.query("one").files[0]?.available, false);
  files.close();
});

test("backfills an empty catalog from extraction copies and session upload blocks", () => {
  const base = mkdtempSync(join(tmpdir(), "cell-files-backfill-"));
  root = base;
  const cellRoot = join(base, "cell");
  const dataDir = join(cellRoot, "data");
  const data = Buffer.from("legacy upload");
  const hex = "ab".repeat(32);
  const address = `sha256:${hex}`;
  mkdirSync(join(dataDir, "files", "ab"), { recursive: true });
  writeFileSync(join(dataDir, "files", "ab", hex), data);
  mkdirSync(join(dataDir, "uploads", "ab", hex), { recursive: true });
  writeFileSync(join(dataDir, "uploads", "ab", hex, "旧文件.wav"), data);
  const block = `<softlet:upload>\n[{"name":"旧文件.wav","mediaType":"audio/wav","bytes":${data.length},"address":"${address}","path":"data/uploads/ab/${hex}/旧文件.wav"}]\n</softlet:upload>`;
  mkdirSync(join(dataDir, "sessions", "sess-1"), { recursive: true });
  writeFileSync(
    join(dataDir, "sessions", "sess-1", "session.jsonl"),
    `${JSON.stringify({ type: "message/context", time: 1700000000000, data: { block: "upload", text: block, mode: "load" } })}\n`
  );
  const files = createFileStore({ cellRoot, dataDir });
  const listed = files.query("旧");
  assert.equal(listed.total, 1);
  assert.deepEqual(
    {
      address: listed.files[0]?.address,
      name: listed.files[0]?.name,
      mediaType: listed.files[0]?.mediaType,
      bytes: listed.files[0]?.bytes,
      createdAt: listed.files[0]?.createdAt
    },
    { address, name: "旧文件.wav", mediaType: "audio/wav", bytes: data.length, createdAt: 1700000000000 }
  );
  files.close();
});

test("keeps names with spaces and Unicode; replaces only path separators and controls", () => {
  assert.equal(safeFileName("my audio (1).wav"), "my audio (1).wav");
  assert.equal(safeFileName("频谱-图.png"), "频谱-图.png");
  assert.equal(safeFileName("a/b\\c"), "a_b_c");
  assert.equal(safeFileName(".."), "file");
  assert.equal(safeFileName(""), "file");
  const safe = safeFileName(`${"x".repeat(400)}.wav`);
  assert.ok(Buffer.byteLength(safe) <= 200);
  assert.ok(safe.endsWith(".wav"));
});

test("renders the upload block as JSON inside softlet tags, deterministically", async () => {
  const { files } = store();
  const ref = await files.upload(chunks(Buffer.from("x")), {
    name: 'say "hi"\nnewline.txt',
    mediaType: ""
  });
  const block = renderUploadBlock([ref]);
  assert.ok(block.startsWith("<softlet:upload>\n"));
  assert.ok(block.endsWith("\n</softlet:upload>"));
  const body = block.slice("<softlet:upload>\n".length, -"\n</softlet:upload>".length);
  assert.deepEqual(JSON.parse(body), [
    {
      name: 'say "hi"\nnewline.txt',
      mediaType: "application/octet-stream",
      bytes: 1,
      address: ref.address,
      path: ref.path
    }
  ]);
  const lines = block.split("\n");
  assert.equal(lines.filter((line) => line === "</softlet:upload>").length, 1);
  assert.equal(renderUploadBlock([ref]), block);
  assert.deepEqual(parseUploadBlock(block), [ref]);
  assert.deepEqual(parseUploadBlock("not a block"), []);
  files.close();
});

test("parses chat file references and refuses malformed ones", () => {
  const address = `sha256:${"a".repeat(64)}`;
  assert.deepEqual(fileRefsOf(undefined), []);
  assert.deepEqual(fileRefsOf([{ address, name: "a.wav", mediaType: "audio/wav" }]), [
    { address, name: "a.wav", mediaType: "audio/wav" }
  ]);
  assert.equal(fileRefsOf([{ address: "sha256:short" }]), undefined);
  assert.equal(fileRefsOf("nope"), undefined);
  assert.equal(fileRefsOf([{ address, name: 3 }]), undefined);
});

test("an empty file is admitted with a real address", async () => {
  const { files } = store();
  const ref = await files.upload(chunks(Buffer.alloc(0)), { name: "empty.bin", mediaType: "application/octet-stream" });
  assert.match(ref.address, /^sha256:[0-9a-f]{64}$/);
  assert.equal(ref.bytes, 0);
  assert.equal(statSync(join(root ?? "", "cell", ...ref.path.split("/"))).size, 0);
  files.close();
});
