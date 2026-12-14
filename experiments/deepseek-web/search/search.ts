/**
 * DeepSeek web search through `POST /v1/tools/search`.
 *
 * The API key and abort signal are supplied by the host. This module owns the
 * query/count rules, request mapping and the result shape a reader can use.
 */
import { DeepSeekWebError } from "../core/errors.ts";
import { postDeepSeekWeb, type DeepSeekWebDeps } from "../core/transport.ts";

export const DEEPSEEK_SEARCH_PATH = "/v1/tools/search";
export const MAX_SEARCH_QUERY_CHARS = 128;
export const MAX_SEARCH_RESULTS = 50;
export const DEFAULT_SEARCH_RESULTS = 10;
/** Per-result budget; the endpoint's own bound is not the context bound. */
export const MAX_SEARCH_CONTENT_CHARS = 12_000;

export type SearchInput = {
  query: string;
  count?: number;
  needContent?: boolean;
  /** The reader's original question; helps the reranker understand intent. */
  oriQuestion?: string;
  /** An IP address, not a region code; DeepSeek validates it and favors localized results. */
  localization?: string;
};

export type SearchHit = {
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: string;
  site?: string;
  icon?: string;
  date?: string;
  authority?: number;
  score?: number;
  contentTruncated?: boolean;
};

export type SearchOutcome = {
  query: string;
  count: number;
  results: SearchHit[];
  note?: string;
};

const EMPTY_RESULT_NOTE = "没有匹配结果；换个 query，或去掉站点/短语限定再试。";

export async function deepseekSearch(input: SearchInput, deps: DeepSeekWebDeps): Promise<SearchOutcome> {
  const query = typeof input.query === "string" ? input.query.trim() : "";
  const queryChars = [...query].length;
  if (queryChars < 1 || queryChars > MAX_SEARCH_QUERY_CHARS) {
    throw new DeepSeekWebError("invalid_query", `需要 1～${MAX_SEARCH_QUERY_CHARS} 个字符`);
  }

  const count = input.count ?? DEFAULT_SEARCH_RESULTS;
  if (!Number.isInteger(count) || count < 1 || count > MAX_SEARCH_RESULTS) {
    throw new DeepSeekWebError("invalid_count", `需要 1～${MAX_SEARCH_RESULTS}`);
  }

  const body: Record<string, unknown> = { query, count, need_content: input.needContent === true };
  const oriQuestion = typeof input.oriQuestion === "string" ? input.oriQuestion.trim() : "";
  if (oriQuestion !== "") body.ori_question = [...oriQuestion].slice(0, MAX_SEARCH_QUERY_CHARS).join("");
  const localization = typeof input.localization === "string" ? input.localization.trim() : "";
  if (localization !== "") body.localization = localization;

  const payload = await postDeepSeekWeb("search", DEEPSEEK_SEARCH_PATH, body, deps);
  const results = hitsOf(payload);
  return {
    query,
    count,
    results,
    ...(results.length === 0 ? { note: EMPTY_RESULT_NOTE } : {})
  };
}

function hitsOf(payload: unknown): SearchHit[] {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return [];
  const raw = (payload as { results?: unknown }).results;
  if (!Array.isArray(raw)) return [];

  const hits: SearchHit[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const content = typeof item.content === "string" ? item.content : "";
    const truncated = content.length > MAX_SEARCH_CONTENT_CHARS;
    const site = textOf(item.site_name);
    const icon = textOf(item.site_icon);
    const date = textOf(item.date);

    hits.push({
      title: textOf(item.title),
      url: textOf(item.url),
      snippet: textOf(item.snippet),
      summary: textOf(item.summary),
      content: truncated ? content.slice(0, MAX_SEARCH_CONTENT_CHARS) : content,
      ...(site === "" ? {} : { site }),
      ...(icon === "" ? {} : { icon }),
      ...(date === "" ? {} : { date }),
      ...(typeof item.authority === "number" ? { authority: item.authority } : {}),
      ...(typeof item.rerank_score === "number" ? { score: item.rerank_score } : {}),
      ...(truncated ? { contentTruncated: true } : {})
    });
  }
  return hits;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
