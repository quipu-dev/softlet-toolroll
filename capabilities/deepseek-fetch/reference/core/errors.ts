/**
 * Failures shared by the DeepSeek web tools.
 *
 * `code` is the machine-readable part; the message keeps the code as a prefix
 * so a plain Error string is still usable in logs.
 */
export class DeepSeekWebError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, detail?: string, status?: number) {
    super(detail === undefined || detail === "" ? code : `${code}: ${detail}`);
    this.name = "DeepSeekWebError";
    this.code = code;
    this.status = status;
  }
}
