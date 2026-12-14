/**
 * Page fetch through DeepSeek's `POST /v1/tools/fetch`.
 *
 * The host supplies the API key and abort signal. The endpoint's input bounds
 * are checked locally; the returned Markdown is cut at the reference context
 * budget and marked when it was cut.
 */
import { DeepSeekWebError } from "../core/errors.ts";
import { postDeepSeekWeb, type DeepSeekWebDeps } from "../core/transport.ts";

export const DEEPSEEK_FETCH_PATH = "/v1/tools/fetch";
export const MAX_FETCH_URL_CHARS = 8192;
export const MAX_FETCH_CONTENT_CHARS = 50_000;

export type FetchInput = { url: string };

export type FetchOutcome = {
  url: string;
  title: string;
  content: string;
  contentTruncated?: boolean;
};

export async function deepseekFetch(input: FetchInput, deps: DeepSeekWebDeps): Promise<FetchOutcome> {
  const url = urlOf(input.url);
  const payload = await postDeepSeekWeb("fetch", DEEPSEEK_FETCH_PATH, { url }, deps);
  const page =
    payload !== null && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  const content = typeof page.content === "string" ? page.content : "";
  const truncated = content.length > MAX_FETCH_CONTENT_CHARS;

  return {
    url,
    title: typeof page.title === "string" ? page.title : "",
    content: truncated ? content.slice(0, MAX_FETCH_CONTENT_CHARS) : content,
    ...(truncated ? { contentTruncated: true } : {})
  };
}

/** An HTTP/HTTPS URL with a host and no credentials, or the reason it is not. */
function urlOf(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (raw === "") throw new DeepSeekWebError("url_required");
  if ([...raw].length > MAX_FETCH_URL_CHARS) {
    throw new DeepSeekWebError("invalid_url", `不能超过 ${MAX_FETCH_URL_CHARS} 个字符`);
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DeepSeekWebError("invalid_url", "需要含 host 的 HTTP/HTTPS URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new DeepSeekWebError("invalid_url", `只支持 HTTP/HTTPS，收到 ${parsed.protocol}`);
  }
  if (parsed.hostname === "") throw new DeepSeekWebError("invalid_url", "缺少 host");
  if (parsed.username !== "" || parsed.password !== "") {
    throw new DeepSeekWebError("invalid_url", "不能携带用户名或密码");
  }
  return raw;
}
