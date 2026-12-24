/** Pure presentation helpers for raw uploads: size, reference text, download URL. */

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export type FileRefLike = {
  address: string;
  name: string;
  mediaType: string;
  bytes: number;
  path: string;
};

/** What “copy reference” puts on the clipboard: one upload-block entry as JSON. */
export function fileReferenceText(file: FileRefLike): string {
  return JSON.stringify(
    {
      name: file.name,
      mediaType: file.mediaType,
      bytes: file.bytes,
      address: file.address,
      path: file.path
    },
    null,
    2
  );
}

/** Where one catalog row downloads its original bytes from. */
export function fileDownloadUrl(file: Pick<FileRefLike, "address" | "name">): string {
  const params = new URLSearchParams({ address: file.address, name: file.name });
  return `/api/file?${params.toString()}`;
}
