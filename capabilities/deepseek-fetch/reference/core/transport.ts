/**
 * The transport shared by DeepSeek's `/v1/tools/search` and `/v1/tools/fetch`.
 *
 * The endpoint is fixed to DeepSeek's official host. The host supplies the API
 * key; this module never reads configuration or credentials itself. Response
 * interpretation stays with each tool.
 */
import { DeepSeekWebError } from "./errors.ts";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_WEB_TIMEOUT_MS = 60_000;

export type DeepSeekWebTool = "search" | "fetch";

export type DeepSeekWebDeps = {
  apiKey: string;
  /** The turn's abort signal, when the host has one. */
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Test seam; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch;
};

const STATUS_HINTS: Readonly<Record<number, string>> = {
  402: "账号余额不足，充值后重试",
  408: "读取请求体超时，可稍后重试",
  413: "请求体超过大小限制",
  429: "超过 QPS 限制，等待后重试",
  500: "服务端错误，可稍后重试",
  504: "下游请求超时，可稍后重试"
};

function timeoutLabel(timeoutMs: number): string {
  return timeoutMs >= 1000 ? `${Math.round(timeoutMs / 1000)} 秒内没有响应` : `${timeoutMs} 毫秒内没有响应`;
}

function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function hintOf(tool: DeepSeekWebTool, status: number): string {
  if (status === 403) return tool === "fetch" ? "请求被安全策略拒绝，换个 URL" : "请求被安全策略拒绝";
  if (status === 404 && tool === "fetch") return "没有取到可用的网页内容：站点拦截、类型不支持或没有正文";
  const hint = STATUS_HINTS[status];
  if (hint !== undefined) return hint;
  return status >= 500 && status < 600 ? "服务端错误，可稍后重试" : "";
}

/** DeepSeek's error shape when it explains itself; bounded raw text otherwise. */
function errorDetail(text: string): string {
  if (text === "") return "";
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === "string" && error !== "") return error;
      if (error !== null && typeof error === "object") {
        const message = (error as { message?: unknown }).message;
        if (typeof message === "string" && message !== "") return message;
      }
    }
  } catch {
    // Not JSON: keep the raw text.
  }
  return text.slice(0, 300);
}

/**
 * One authenticated POST to a DeepSeek web endpoint.
 *
 * The timeout and the caller's signal are folded into one controller. The
 * caller's abort wins when both happen, so a stopped turn is not reported as a
 * service timeout.
 */
export async function postDeepSeekWeb(
  tool: DeepSeekWebTool,
  path: string,
  body: unknown,
  deps: DeepSeekWebDeps
): Promise<unknown> {
  if (typeof deps.apiKey !== "string" || deps.apiKey.trim() === "") {
    throw new DeepSeekWebError(`${tool}_unavailable`, "缺少 DeepSeek API key");
  }
  if (isAborted(deps.signal)) {
    throw new DeepSeekWebError(`${tool}_aborted`);
  }

  const timeoutMs = deps.timeoutMs ?? DEEPSEEK_WEB_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const forward = (): void => controller.abort();
  deps.signal?.addEventListener("abort", forward, { once: true });

  try {
    const response = await (deps.fetch ?? globalThis.fetch)(`${DEEPSEEK_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${deps.apiKey}`
      },
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!response.ok) {
      const detail = errorDetail(await response.text());
      const hint = hintOf(tool, response.status);
      throw new DeepSeekWebError(
        `${tool}_failed`,
        `HTTP ${response.status}${detail === "" ? "" : ` ${detail}`}${hint === "" ? "" : `（${hint}）`}`,
        response.status
      );
    }

    return (await response.json()) as unknown;
  } catch (error) {
    if (isAborted(deps.signal)) {
      throw new DeepSeekWebError(`${tool}_aborted`);
    }
    if (controller.signal.aborted) {
      throw new DeepSeekWebError(`${tool}_timeout`, timeoutLabel(timeoutMs));
    }
    if (error instanceof DeepSeekWebError) throw error;
    throw new DeepSeekWebError(`${tool}_failed`, error instanceof Error ? error.message : String(error));
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener("abort", forward);
  }
}
