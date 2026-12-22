/**
 * Raw uploads: the user's original bytes, kept exactly as given.
 *
 * Three pieces under `data/`:
 *   - objects: `data/files/<shard>/<sha256>` — content-addressed, write-once,
 *     never rewritten. The name and media type are not stored here: a block is
 *     just bytes.
 *   - `data/files/index.sqlite` — a small SQLite catalog mapping address to the
 *     file names / media types it was uploaded as. It is the durable directory
 *     that survives extraction deletion and sessions nobody kept: given only an
 *     address, the original name and type can still be recovered. The catalog is
 *     an index, not the truth of the bytes (deleting it never hurts an object).
 *   - extraction: `data/uploads/<shard>/<sha256>/<name>` — a copy of the bytes
 *     under the upload's original name, so tools can read them at a stable
 *     cell-relative path. This copy is a view: it can be deleted and rebuilt
 *     from the object plus the catalog.
 *
 * Both areas shard on the first two hex digits of the digest (256 buckets), so
 * a large collection never puts thousands of entries in one directory. The
 * `.tmp/` directory is the only place a partial upload lives; a finished
 * object enters its shard through one atomic rename.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Largest raw upload the host accepts; the contract publishes this number. */
export const MAX_FILE_BYTES = 512 * 1024 * 1024;
/** Block name and tag the model reads for the files of one user message. */
export const UPLOAD_BLOCK = "upload";
/** How many rows the file listing sends back at most. */
export const MAX_FILE_ROWS = 500;

const ADDRESS = /^sha256:[0-9a-f]{64}$/;
/** Longest file name in bytes; longer names are cut, keeping a short extension. */
const MAX_NAME_BYTES = 200;

/** One uploaded file as it appears in the upload block and the page. */
export type UploadedFile = {
  address: string;
  name: string;
  mediaType: string;
  bytes: number;
  /** Cell-relative path of the extracted copy (or absolute outside the cell). */
  path: string;
};

/** One row of the file catalog, as the files tab lists it. */
export type StoredFile = UploadedFile & {
  createdAt: number;
  /** Whether the object bytes are still in the object area. */
  available: boolean;
};

export type FileQueryResult = { files: StoredFile[]; total: number };

/** What a client cites when sending a message with files. */
export type FileRefInput = { address: string; name?: string; mediaType?: string };

export function isAddress(value: string): boolean {
  return ADDRESS.test(value);
}

/** The shard directory for a hex digest: its first two characters. */
export function shardOf(hex: string): string {
  return hex.slice(0, 2);
}

/**
 * Keep the original name; only characters a file name cannot carry become
 * `_`. Spaces, quotes and Unicode stay. The directory per object already makes
 * collisions impossible, so no other rewriting is needed.
 */
export function safeFileName(name: string): string {
  let out = "";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    out += char === "/" || char === "\\" || code === 0 || code < 0x20 || code === 0x7f ? "_" : char;
  }
  if (out === "" || out === "." || out === "..") out = "file";
  if (Buffer.byteLength(out) <= MAX_NAME_BYTES) return out;
  const dot = out.lastIndexOf(".");
  const extension = dot > 0 ? out.slice(dot) : "";
  const keep = extension !== "" && Buffer.byteLength(extension) <= 24 ? extension : "";
  const base = keep === "" ? out : out.slice(0, dot);
  const limit = MAX_NAME_BYTES - Buffer.byteLength(keep);
  let head = "";
  let bytes = 0;
  for (const char of base) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) break;
    head += char;
    bytes += size;
  }
  return `${head === "" ? "file" : head}${keep}`;
}

/**
 * The block one user message's files travel in. The body is JSON: the model
 * reads names with spaces, quotes or newlines verbatim, and no name can forge
 * the closing tag because JSON escapes control characters.
 */
export function renderUploadBlock(files: readonly UploadedFile[]): string {
  const entries = files.map((file) => ({
    name: file.name,
    mediaType: file.mediaType,
    bytes: file.bytes,
    address: file.address,
    path: file.path
  }));
  return `<softlet:${UPLOAD_BLOCK}>\n${JSON.stringify(entries, null, 2)}\n</softlet:${UPLOAD_BLOCK}>`;
}

/** Read the files back out of a rendered `<softlet:upload>` block (JSON body). */
export function parseUploadBlock(text: string): UploadedFile[] {
  const start = text.startsWith(`<softlet:${UPLOAD_BLOCK}>\n`) ? `<softlet:${UPLOAD_BLOCK}>\n`.length : 0;
  const end = text.endsWith(`\n</softlet:${UPLOAD_BLOCK}>`)
    ? text.length - `\n</softlet:${UPLOAD_BLOCK}>`.length
    : text.length;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((entry) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
    const record = entry as Record<string, unknown>;
    if (
      typeof record.address !== "string" ||
      typeof record.name !== "string" ||
      typeof record.mediaType !== "string" ||
      typeof record.bytes !== "number" ||
      typeof record.path !== "string"
    ) {
      return [];
    }
    return [
      {
        address: record.address,
        name: record.name,
        mediaType: record.mediaType,
        bytes: record.bytes,
        path: record.path
      }
    ];
  });
}

/** Parse the `files` field of a chat request; `undefined` means malformed. */
export function fileRefsOf(value: unknown): FileRefInput[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const refs: FileRefInput[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const record = entry as Record<string, unknown>;
    if (typeof record.address !== "string" || !ADDRESS.test(record.address)) return undefined;
    if (record.name !== undefined && typeof record.name !== "string") return undefined;
    if (record.mediaType !== undefined && typeof record.mediaType !== "string") return undefined;
    refs.push({
      address: record.address,
      ...(typeof record.name === "string" && record.name !== "" ? { name: record.name } : {}),
      ...(typeof record.mediaType === "string" && record.mediaType !== ""
        ? { mediaType: record.mediaType }
        : {})
    });
  }
  return refs;
}

export type FileStore = {
  /** Stream one upload into the object area; returns its address and size. */
  put(stream: AsyncIterable<unknown>, limit?: number): Promise<{ address: string; bytes: number }>;
  /** Admit one upload: store the bytes, record its name in the catalog, extract a copy. */
  upload(
    stream: AsyncIterable<unknown>,
    input: { name?: string; mediaType?: string; limit?: number }
  ): Promise<UploadedFile>;
  /** Resolve a client reference against the catalog and store, extracting a missing copy. */
  resolve(ref: FileRefInput): UploadedFile | undefined;
  /** Search the catalog by file name or address hash, newest first. */
  query(q?: string, limit?: number): FileQueryResult;
  has(address: string): boolean;
  size(address: string): number;
  read(address: string): Buffer;
  /** Absolute path of the stored object. */
  objectPath(address: string): string;
  /** Absolute path of the extracted copy for this name. */
  extractionPath(address: string, name: string): string;
  close(): void;
};

type Row = { address: string; name: string; media_type: string; bytes: number; created_at: number };

export function createFileStore(options: { cellRoot: string; dataDir: string }): FileStore {
  const cellRoot = resolve(options.cellRoot);
  const dataDir = resolve(options.dataDir);
  const objectsRoot = join(dataDir, "files");
  const tempRoot = join(objectsRoot, ".tmp");
  const uploadsRoot = join(dataDir, "uploads");
  mkdirSync(objectsRoot, { recursive: true });

  const db = new DatabaseSync(join(objectsRoot, "index.sqlite"));
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec(
    "CREATE TABLE IF NOT EXISTS files (" +
      "address TEXT NOT NULL, " +
      "name TEXT NOT NULL, " +
      "media_type TEXT NOT NULL, " +
      "bytes INTEGER NOT NULL, " +
      "created_at INTEGER NOT NULL, " +
      "PRIMARY KEY (address, name)" +
      ") WITHOUT ROWID"
  );
  const insert = db.prepare(
    "INSERT INTO files(address, name, media_type, bytes, created_at) VALUES(?, ?, ?, ?, ?) " +
      "ON CONFLICT(address, name) DO UPDATE SET " +
      "media_type = excluded.media_type, bytes = excluded.bytes, created_at = excluded.created_at"
  );
  const byAddress = db.prepare(
    "SELECT address, name, media_type, bytes, created_at FROM files WHERE address = ? ORDER BY created_at DESC, name ASC"
  );
  const byAddressName = db.prepare(
    "SELECT address, name, media_type, bytes, created_at FROM files WHERE address = ? AND name = ?"
  );
  const count = db.prepare("SELECT COUNT(*) AS n FROM files");
  const countLike = db.prepare(
    "SELECT COUNT(*) AS n FROM files WHERE name LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\'"
  );
  const search = db.prepare(
    "SELECT address, name, media_type, bytes, created_at FROM files " +
      "WHERE name LIKE ? ESCAPE '\\' OR address LIKE ? ESCAPE '\\' " +
      "ORDER BY created_at DESC, name ASC LIMIT ?"
  );

  function record(address: string, name: string, mediaType: string, bytes: number, createdAt: number): void {
    insert.run(address, name, mediaType, bytes, createdAt);
  }

  function hexOf(address: string): string {
    if (!ADDRESS.test(address)) throw new Error("bad_file_address");
    return address.slice("sha256:".length);
  }

  function objectPath(address: string): string {
    const hex = hexOf(address);
    return join(objectsRoot, shardOf(hex), hex);
  }

  function extractionPath(address: string, name: string): string {
    const hex = hexOf(address);
    return join(uploadsRoot, shardOf(hex), hex, safeFileName(name));
  }

  function relativeToCell(absolute: string): string {
    const rel = relative(cellRoot, absolute);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return absolute;
    return rel.split(sep).join("/");
  }

  async function put(
    stream: AsyncIterable<unknown>,
    limit = MAX_FILE_BYTES
  ): Promise<{ address: string; bytes: number }> {
    mkdirSync(tempRoot, { recursive: true });
    const temp = join(tempRoot, `${randomUUID()}.part`);
    const fd = openSync(temp, "wx");
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string);
        if (buffer.length === 0) continue;
        bytes += buffer.length;
        if (bytes > limit) throw new Error("file_too_large");
        hash.update(buffer);
        writeSync(fd, buffer);
      }
    } catch (error) {
      closeSync(fd);
      rmSync(temp, { force: true });
      throw error;
    }
    closeSync(fd);
    const hex = hash.digest("hex");
    const target = join(objectsRoot, shardOf(hex), hex);
    try {
      if (existsSync(target)) {
        rmSync(temp, { force: true });
      } else {
        mkdirSync(dirname(target), { recursive: true });
        renameSync(temp, target);
      }
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    return { address: `sha256:${hex}`, bytes };
  }

  async function upload(
    stream: AsyncIterable<unknown>,
    input: { name?: string; mediaType?: string; limit?: number }
  ): Promise<UploadedFile> {
    const name = typeof input.name === "string" && input.name !== "" ? input.name : "file";
    const mediaType = normalizedMediaType(input.mediaType);
    const stored = await put(stream, input.limit);
    // Record the catalog row before extracting: the name survives even if the
    // extraction copy cannot be written.
    record(stored.address, name, mediaType, stored.bytes, Date.now());
    const target = extractionPath(stored.address, name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(objectPath(stored.address), target);
    return {
      address: stored.address,
      name,
      mediaType,
      bytes: stored.bytes,
      path: relativeToCell(target)
    };
  }

  function lookUpName(address: string): string {
    const hex = hexOf(address);
    try {
      const entry = readdirSync(join(uploadsRoot, shardOf(hex), hex), { withFileTypes: true }).find(
        (candidate) => candidate.isFile()
      );
      return entry?.name ?? "file";
    } catch {
      return "file";
    }
  }

  function resolveRef(ref: FileRefInput): UploadedFile | undefined {
    if (typeof ref.address !== "string" || !ADDRESS.test(ref.address)) return undefined;
    const source = objectPath(ref.address);
    if (!existsSync(source)) return undefined;
    const bytes = statSync(source).size;
    const rows = byAddress.all(ref.address) as unknown as Row[];
    const named = ref.name !== undefined && ref.name !== "" ? rows.find((row) => row.name === ref.name) : undefined;
    const known = named ?? rows[0];
    const name =
      typeof ref.name === "string" && ref.name !== "" ? ref.name : (known?.name ?? lookUpName(ref.address));
    const mediaType =
      typeof ref.mediaType === "string" && ref.mediaType.trim() !== ""
        ? normalizedMediaType(ref.mediaType)
        : normalizedMediaType(known?.media_type);
    const target = extractionPath(ref.address, name);
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    return {
      address: ref.address,
      name,
      mediaType,
      bytes,
      path: relativeToCell(target)
    };
  }

  function query(q = "", limit = 200): FileQueryResult {
    const bounded = Math.max(1, Math.min(MAX_FILE_ROWS, Math.trunc(limit)));
    const trimmed = q.trim();
    const pattern = `%${trimmed.replace(/[\\%_]/g, "\\$&")}%`;
    const total = trimmed === ""
      ? Number((count.get() as { n?: number } | undefined)?.n ?? 0)
      : Number((countLike.get(pattern, pattern) as { n?: number } | undefined)?.n ?? 0);
    const rows = (trimmed === ""
      ? (db.prepare(
          "SELECT address, name, media_type, bytes, created_at FROM files ORDER BY created_at DESC, name ASC LIMIT ?"
        ).all(bounded) as unknown as Row[])
      : (search.all(pattern, pattern, bounded) as unknown as Row[]));
    return {
      total,
      files: rows.map((row) => {
        const available = existsSync(objectPath(row.address));
        return {
          address: row.address,
          name: row.name,
          mediaType: row.media_type,
          bytes: Number(row.bytes),
          createdAt: Number(row.created_at),
          path: relativeToCell(extractionPath(row.address, row.name)),
          available
        };
      })
    };
  }

  function has(address: string): boolean {
    try {
      return statSync(objectPath(address)).isFile();
    } catch {
      return false;
    }
  }

  function size(address: string): number {
    return statSync(objectPath(address)).size;
  }

  function read(address: string): Buffer {
    return readFileSync(objectPath(address));
  }

  // One-time bootstrap inside the store: when the catalog is empty but uploads
  // already exist on disk, rebuild rows from the extraction area and the
  // session logs (the logs carry the exact media type). Not kept as a tool.
  const existing = Number((count.get() as { n?: number } | undefined)?.n ?? 0);
  if (existing === 0) backfill();

  function backfill(): void {
    const mediaTypes = new Map<string, string>();
    const sessions = join(dataDir, "sessions");
    if (existsSync(sessions)) {
      for (const entry of readdirSync(sessions, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const directory = join(sessions, entry.name);
        let names: string[];
        try {
          names = readdirSync(directory).filter((file) => file.endsWith(".jsonl"));
        } catch {
          continue;
        }
        for (const file of names) {
          for (const line of readFileSync(join(directory, file), "utf8").split("\n")) {
            if (line.trim() === "") continue;
            let record_: Record<string, unknown>;
            try {
              record_ = JSON.parse(line) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (record_.type !== "message/context") continue;
            const data = record_.data as Record<string, unknown> | undefined;
            if (data?.block !== UPLOAD_BLOCK || typeof data.text !== "string") continue;
            const text = data.text;
            const start = text.startsWith("<softlet:upload>\n") ? "<softlet:upload>\n".length : 0;
            const end = text.endsWith("\n</softlet:upload>") ? text.length - "\n</softlet:upload>".length : text.length;
            let parsed: unknown;
            try {
              parsed = JSON.parse(text.slice(start, end));
            } catch {
              continue;
            }
            if (!Array.isArray(parsed)) continue;
            const time = typeof record_.time === "number" ? record_.time : Date.now();
            for (const item of parsed) {
              if (item === null || typeof item !== "object") continue;
              const f = item as Record<string, unknown>;
              if (
                typeof f.address !== "string" ||
                !ADDRESS.test(f.address) ||
                typeof f.name !== "string" ||
                typeof f.mediaType !== "string" ||
                typeof f.bytes !== "number"
              ) {
                continue;
              }
              mediaTypes.set(`${f.address}\u0000${f.name}`, f.mediaType);
              if (existsSync(objectPath(f.address))) {
                record(f.address, f.name, f.mediaType, statSync(objectPath(f.address)).size, time);
              }
            }
          }
        }
      }
    }
    // Names still on disk in the extraction area (covers uploads no session kept).
    if (!existsSync(uploadsRoot)) return;
    for (const shard of readdirSync(uploadsRoot, { withFileTypes: true })) {
      if (!shard.isDirectory() || shard.name.length !== 2) continue;
      for (const object of readdirSync(join(uploadsRoot, shard.name), { withFileTypes: true })) {
        if (!object.isDirectory() || !/^[0-9a-f]{64}$/.test(object.name)) continue;
        const address = `sha256:${object.name}`;
        if (!existsSync(objectPath(address))) continue;
        const bytes = statSync(objectPath(address)).size;
        for (const file of readdirSync(join(uploadsRoot, shard.name, object.name), { withFileTypes: true })) {
          if (!file.isFile()) continue;
          const key = `${address}\u0000${file.name}`;
          if (mediaTypes.has(key)) continue;
          let createdAt = Date.now();
          try {
            createdAt = Math.round(statSync(join(uploadsRoot, shard.name, object.name, file.name)).mtimeMs);
          } catch {
            // keep now
          }
          record(address, file.name, "application/octet-stream", bytes, createdAt);
        }
      }
    }
  }

  return {
    put,
    upload,
    resolve: resolveRef,
    query,
    has,
    size,
    read,
    objectPath,
    extractionPath,
    close: () => db.close()
  };
}

function normalizedMediaType(value: unknown): string {
  if (typeof value !== "string") return "application/octet-stream";
  const trimmed = value.trim();
  return trimmed === "" ? "application/octet-stream" : trimmed;
}
