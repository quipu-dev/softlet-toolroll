import { useEffect, useRef, useState } from "react";
import { writeClipboard } from "./clipboard.ts";
import { fileDownloadUrl, fileReferenceText, formatBytes } from "../core/file-view.ts";

/**
 * One row of the host's file catalog. The target cell may name these types and
 * fields as it likes; the reference keeps them identical to the host JSON so
 * the component drops in unchanged.
 */
export type StoredFile = {
  address: string;
  name: string;
  mediaType: string;
  bytes: number;
  createdAt: number;
  path: string;
  available: boolean;
};

export type FilesSnapshot = { files: StoredFile[]; total: number };

function rowKey(file: StoredFile): string {
  return `${file.address}\u0000${file.name}`;
}

/**
 * The uploaded-files area: what the cell's catalog remembers, searchable by
 * file name or hash. Each row carries its metadata and offers copying the
 * reference (one upload-block JSON entry) or downloading the original bytes.
 * It takes only `active` and `onQuery` — transport stays with the page.
 */
export function Files(props: {
  /** The files tab is visible: only then is the catalog read. */
  active: boolean;
  /** Read the catalog from the host; the page owns the transport. */
  onQuery: (q?: string) => Promise<FilesSnapshot>;
}) {
  const [q, setQ] = useState("");
  const [copied, setCopied] = useState<{ key: string; state: "copied" | "failed" } | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<FilesSnapshot | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);

  useEffect(() => {
    if (!props.active) return;
    const current = ++sequence.current;
    setLoading(true);
    setCopied(undefined);
    props
      .onQuery(q.trim() === "" ? undefined : q.trim())
      .then((next) => {
        if (sequence.current !== current) return;
        setSnapshot(next);
        setError(undefined);
      })
      .catch((failure: unknown) => {
        if (sequence.current !== current) return;
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => {
        if (sequence.current === current) setLoading(false);
      });
  }, [props.active, q, props.onQuery]);

  const copy = async (file: StoredFile): Promise<void> => {
    const key = rowKey(file);
    const ok = await writeClipboard(fileReferenceText(file));
    setCopied({ key, state: ok ? "copied" : "failed" });
  };

  const files = snapshot?.files ?? [];

  return (
    <div className="files">
      <div className="files-search">
        <input
          type="search"
          value={q}
          placeholder="按文件名或 hash 搜索"
          aria-label="搜索文件"
          onChange={(event) => setQ(event.target.value)}
        />
        {snapshot === undefined ? null : (
          <span className="files-count">
            {snapshot.total} 个文件
            {files.length < snapshot.total ? ` · 显示前 ${files.length}` : ""}
          </span>
        )}
      </div>
      {error === undefined ? null : <p className="files-note warn">读取失败：{error}</p>}
      {loading && snapshot === undefined ? <p className="files-note">正在读取…</p> : null}
      {snapshot !== undefined && files.length === 0 ? (
        <p className="files-note">{q.trim() === "" ? "还没有上传文件。" : "没有匹配的文件。"}</p>
      ) : null}
      <ul className="files-list">
        {files.map((file) => {
          const key = rowKey(file);
          const state = copied?.key === key ? copied.state : "idle";
          return (
            <li className="files-row" key={key}>
              <div className="files-main">
                <span className="files-name" title={file.name}>
                  {file.name}
                </span>
                <span className="files-meta">
                  {formatBytes(file.bytes)} · {file.mediaType} · {new Date(file.createdAt).toLocaleString()}
                  {file.available ? "" : " · 对象已丢失"}
                </span>
                <span className="files-address" title={file.address}>
                  {file.address}
                </span>
                <span className="files-path" title={file.path}>
                  {file.path}
                </span>
              </div>
              <div className="files-actions">
                <button
                  type="button"
                  className="files-action"
                  data-state={state}
                  onClick={() => void copy(file)}
                  onPointerLeave={() => setCopied((current) => (current?.key === key ? undefined : current))}
                >
                  {state === "copied" ? "已复制" : state === "failed" ? "复制失败" : "复制引用"}
                </button>
                <a className="files-action" href={fileDownloadUrl(file)} download={file.name}>
                  下载
                </a>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
