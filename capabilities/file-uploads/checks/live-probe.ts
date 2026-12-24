/**
 * Opt-in live check against one running cell.
 *
 *   FILE_UPLOADS_PROBE_URL=http://127.0.0.1:4300 node live-probe.ts
 *   FILE_UPLOADS_PROBE_URL=http://127.0.0.1:4300 node live-probe.ts --cell-root <cell-dir>
 *   FILE_UPLOADS_PROBE_URL=http://127.0.0.1:4300 node live-probe.ts --chat
 *
 * Default stage needs no model: it uploads a small probe file, asserts the
 * content address, the catalog listing (by name and by hash), the attachment
 * download, the address-only download through the catalog, and the two error
 * replies. `--cell-root` also deletes the extraction copy and asserts the
 * download rebuilds it (needs filesystem access to the target cell's data).
 * `--chat` runs one turn carrying the uploaded file and asserts the model
 * request's upload block was announced; it needs a configured model and may
 * cost tokens.
 *
 * It writes one probe row into the target cell's catalog and leaves it there
 * unless the caller cleans up. It is not part of the deterministic test suite.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
let base = (process.env.FILE_UPLOADS_PROBE_URL ?? "").trim();
let cellRoot: string | undefined;
let chat = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index] ?? "";
  if (arg === "--chat") chat = true;
  else if (arg === "--cell-root") cellRoot = args[++index];
  else if (arg.startsWith("http://") || arg.startsWith("https://")) base = arg;
  else {
    console.error(`unknown argument: ${arg}`);
    process.exit(2);
  }
}
base = base.replace(/\/+$/, "");
if (base === "") {
  console.error("usage: FILE_UPLOADS_PROBE_URL=http://127.0.0.1:<port> node live-probe.ts [--cell-root <dir>] [--chat]");
  process.exit(2);
}

const problems: string[] = [];
function check(condition: boolean, message: string): void {
  if (condition) console.log(`ok   ${message}`);
  else {
    problems.push(message);
    console.log(`FAIL ${message}`);
  }
}

const token = randomUUID().slice(0, 8);
const name = `probe ${token} 文件.txt`;
const mediaType = "text/plain";
const bytes = Buffer.from(`file-uploads probe payload ${token}\n`);
const expectedHash = createHash("sha256").update(bytes).digest("hex");
const expectedAddress = `sha256:${expectedHash}`;

const upload = await fetch(
  `${base}/api/file?name=${encodeURIComponent(name)}&mediaType=${encodeURIComponent(mediaType)}`,
  { method: "POST", body: bytes }
);
const uploadBody = (await upload.json().catch(() => ({}))) as {
  file?: { address?: string; name?: string; mediaType?: string; bytes?: number; path?: string };
};
const file = uploadBody.file;
check(upload.ok, `upload: POST /api/file answered ${upload.status}`);
check(file?.address === expectedAddress, `upload: address is the sha256 of the bytes (${String(file?.address)})`);
check(file?.name === name, `upload: the original name is kept (${String(file?.name)})`);
check(file?.mediaType === mediaType, `upload: the declared media type is kept (${String(file?.mediaType)})`);
check(file?.bytes === bytes.length, `upload: the byte count is ${String(file?.bytes)}`);
check(
  typeof file?.path === "string" && /^data\/uploads\/[0-9a-f]{2}\/[0-9a-f]{64}\//.test(file.path),
  `upload: the extraction path is sharded and deterministic (${String(file?.path)})`
);
if (file?.address === undefined || file.path === undefined) {
  console.log(`file-uploads probe: ${problems.length} failed`);
  process.exit(1);
}

const listed = (await (await fetch(`${base}/api/files?q=${encodeURIComponent(token)}`)).json().catch(() => ({}))) as {
  files?: Array<{ address?: string; name?: string; mediaType?: string; bytes?: number; available?: boolean }>;
  total?: number;
};
check(
  (listed.total ?? 0) >= 1 &&
    listed.files?.some(
      (entry) =>
        entry.address === file.address &&
        entry.name === name &&
        entry.mediaType === mediaType &&
        entry.bytes === bytes.length &&
        entry.available === true
    ) === true,
  "files: the catalog lists the upload with its metadata"
);
const byHash = (await (await fetch(`${base}/api/files?q=${encodeURIComponent(expectedHash.slice(0, 12))}`)).json().catch(() => ({}))) as {
  files?: Array<{ address?: string }>;
};
check(
  byHash.files?.some((entry) => entry.address === file.address) === true,
  "files: search matches the address hash"
);

const download = await fetch(
  `${base}/api/file?address=${encodeURIComponent(file.address)}&name=${encodeURIComponent(name)}`
);
check(download.ok, `download: GET /api/file answered ${download.status}`);
check(
  download.headers.get("content-disposition")?.startsWith("attachment;") === true,
  "download: the reply is an attachment"
);
check(Buffer.from(await download.arrayBuffer()).equals(bytes), "download: the exact bytes come back");

const byAddress = await fetch(`${base}/api/file?address=${encodeURIComponent(file.address)}`);
check(byAddress.ok && Buffer.from(await byAddress.arrayBuffer()).equals(bytes), "download: the address alone resolves through the catalog");

if (cellRoot !== undefined) {
  const extracted = join(cellRoot, ...file.path.split("/"));
  check(existsSync(extracted), `extract: the extraction copy exists (${file.path})`);
  rmSync(extracted, { force: true });
  const rebuilt = await fetch(`${base}/api/file?address=${encodeURIComponent(file.address)}`);
  check(rebuilt.ok && Buffer.from(await rebuilt.arrayBuffer()).equals(bytes), "recover: deleting the extraction copy still downloads");
  check(
    existsSync(extracted) && statSync(extracted).size === bytes.length && readFileSync(extracted).equals(bytes),
    "recover: the extraction copy is rebuilt at the same path"
  );
} else {
  console.log("skip extraction recovery (pass --cell-root <cell-dir> to check it)");
}

const missing = await fetch(`${base}/api/file?address=${encodeURIComponent(`sha256:${"0".repeat(64)}`)}`);
check(missing.status === 404, `errors: an unknown address answers 404 (${missing.status})`);
const badLimit = await fetch(`${base}/api/files?limit=0`);
check(badLimit.status === 400, `errors: a bad limit answers 400 (${badLimit.status})`);
const badRef = await fetch(`${base}/api/chat`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: "probe", files: [{ address: "sha256:short" }] })
});
check(badRef.status === 400, `errors: a malformed file reference answers 400 (${badRef.status})`);

if (chat) {
  const response = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      text: "file uploads probe",
      files: [{ address: file.address, name, mediaType }]
    })
  });
  const raw = await response.text();
  const events = raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => {
      try {
        return JSON.parse(line.slice(6)) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((event): event is Record<string, unknown> => event !== undefined);
  const uploadEvent = events.find((event) => event.type === "context" && event.block === "upload");
  check(response.ok, `chat: POST /api/chat answered ${response.status}`);
  check(
    uploadEvent !== undefined && typeof uploadEvent.text === "string" && uploadEvent.text.includes(file.address),
    "chat: the upload block reaches the turn as its own context event"
  );
  const done = events.find((event) => event.type === "done");
  check(done !== undefined, `chat: the turn settled (${String(done?.status)})`);
} else {
  console.log("skip chat turn (pass --chat with a model configured to check the block in a real request)");
}

console.log(problems.length === 0 ? "file-uploads probe ok" : `file-uploads probe: ${problems.length} failed`);
process.exit(problems.length === 0 ? 0 : 1);
