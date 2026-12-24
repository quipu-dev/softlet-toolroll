/**
 * Framework-neutral handlers behind the three HTTP routes of this tool.
 *
 * The target cell owns its router and response helpers. Each function here
 * takes the store, the raw request stream (for uploads) or query parameters,
 * and returns a small reply value the adapter turns into an HTTP response:
 *
 *   - `json`: send the body as JSON with the given status;
 *   - `download`: stream the file at `path` with the given headers;
 *   - `error`: send `{ error }` with the given status.
 */
import { MAX_FILE_BYTES, type FileStore } from "../core/files.ts";

export type FileReply =
  | { kind: "json"; status: number; body: unknown }
  | { kind: "download"; status: number; headers: Record<string, string>; path: string }
  | { kind: "error"; status: number; error: string };

/** `POST /api/file?name=…&mediaType=…` — stream the body into the store. */
export async function uploadReply(
  store: FileStore,
  stream: AsyncIterable<unknown>,
  query: { name?: string | null; mediaType?: string | null },
  limit = MAX_FILE_BYTES
): Promise<FileReply> {
  try {
    const file = await store.upload(stream, {
      name: query.name ?? "",
      ...(query.mediaType === null || query.mediaType === undefined ? {} : { mediaType: query.mediaType }),
      limit
    });
    return { kind: "json", status: 200, body: { file } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === "file_too_large") return { kind: "error", status: 413, error: "file_too_large" };
    return { kind: "error", status: 400, error: message };
  }
}

/** `GET /api/files?q=…&limit=…` — search the catalog by name or address hash. */
export function listReply(store: FileStore, query: { q?: string | null; limit?: string | null }): FileReply {
  const raw = query.limit;
  const limit = raw === null || raw === undefined || raw === "" ? 200 : Number(raw);
  if (!Number.isFinite(limit) || limit <= 0) return { kind: "error", status: 400, error: "invalid_limit" };
  return { kind: "json", status: 200, body: store.query(query.q ?? "", limit) };
}

/** `GET /api/file?address=…&name=…` — download the original bytes as an attachment. */
export function downloadReply(
  store: FileStore,
  query: { address?: string | null; name?: string | null }
): FileReply {
  const address = query.address ?? "";
  const file = store.resolve({
    address,
    ...(typeof query.name === "string" && query.name !== "" ? { name: query.name } : {})
  });
  if (file === undefined) return { kind: "error", status: 404, error: "not_found" };
  return {
    kind: "download",
    status: 200,
    path: store.objectPath(file.address),
    headers: {
      "content-type": file.mediaType,
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`
    }
  };
}
