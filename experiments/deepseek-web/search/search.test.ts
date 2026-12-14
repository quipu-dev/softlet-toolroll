import test from "node:test";
import assert from "node:assert/strict";
import {
  DEEPSEEK_SEARCH_PATH,
  MAX_SEARCH_CONTENT_CHARS,
  MAX_SEARCH_QUERY_CHARS,
  MAX_SEARCH_RESULTS,
  deepseekSearch
} from "./search.ts";

type Call = { url: string; init: RequestInit };

function stubFetch(body: unknown, status = 200): { calls: Call[]; fetch: typeof globalThis.fetch } {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" }
    });
  }) as typeof globalThis.fetch;
  return { calls, fetch: impl };
}

function hangs(): typeof globalThis.fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => {
    await new Promise<void>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted === true) {
        reject(new Error("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    return new Response("{}");
  }) as typeof globalThis.fetch;
}

function rejectsWith(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof Error, "expected an Error");
    assert.equal((error as { code?: string }).code, code);
    return true;
  };
}

test("posts the documented request and maps the result fields", async () => {
  const { calls, fetch } = stubFetch({
    results: [
      {
        rerank_score: 2.4,
        title: "DeepSeek V4",
        url: "https://example.com/v4",
        snippet: "short",
        summary: "long",
        content: "",
        site_name: "Example",
        site_icon: "https://example.com/favicon.ico",
        date: "2026-06-01T00:00:00+00:00",
        authority: 3
      }
    ]
  });

  const outcome = await deepseekSearch(
    {
      query: "  DeepSeek API documentation  ",
      count: 3,
      oriQuestion: "怎么用 DeepSeek 的搜索",
      localization: " 1.2.3.4 "
    },
    { apiKey: "sk-test", fetch }
  );

  const [call] = calls;
  assert.equal(call?.url, `https://api.deepseek.com${DEEPSEEK_SEARCH_PATH}`);
  assert.equal(call?.init.method, "POST");
  assert.equal((call?.init.headers as Record<string, string>).authorization, "Bearer sk-test");
  assert.deepEqual(JSON.parse(String(call?.init.body)), {
    query: "DeepSeek API documentation",
    count: 3,
    need_content: false,
    ori_question: "怎么用 DeepSeek 的搜索",
    localization: "1.2.3.4"
  });

  assert.equal(outcome.query, "DeepSeek API documentation");
  assert.equal(outcome.count, 3);
  assert.equal(outcome.note, undefined);
  assert.equal(outcome.results.length, 1);
  assert.deepEqual(outcome.results[0], {
    title: "DeepSeek V4",
    url: "https://example.com/v4",
    snippet: "short",
    summary: "long",
    content: "",
    site: "Example",
    icon: "https://example.com/favicon.ico",
    date: "2026-06-01T00:00:00+00:00",
    authority: 3,
    score: 2.4
  });
});

test("returns an empty list with a note rather than an error", async () => {
  const { fetch } = stubFetch({ results: [] });
  const outcome = await deepseekSearch({ query: "nothing here" }, { apiKey: "sk-test", fetch });

  assert.deepEqual(outcome.results, []);
  assert.equal(typeof outcome.note, "string");
  assert.notEqual(outcome.note, "");
});

test("truncates a body that would exceed the per-result budget", async () => {
  const { calls, fetch } = stubFetch({
    results: [{ title: "t", url: "u", snippet: "", summary: "", content: "x".repeat(MAX_SEARCH_CONTENT_CHARS + 10) }]
  });
  const outcome = await deepseekSearch({ query: "q", needContent: true }, { apiKey: "sk-test", fetch });

  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    query: "q",
    count: 10,
    need_content: true
  });
  assert.equal(outcome.results[0]?.content.length, MAX_SEARCH_CONTENT_CHARS);
  assert.equal(outcome.results[0]?.contentTruncated, true);
});

test("refuses query and count outside the endpoint bounds before calling the network", async () => {
  const { calls, fetch } = stubFetch({ results: [] });
  const deps = { apiKey: "sk-test", fetch };

  await assert.rejects(deepseekSearch({ query: "   " }, deps), rejectsWith("invalid_query"));
  await assert.rejects(deepseekSearch({ query: "q".repeat(MAX_SEARCH_QUERY_CHARS + 1) }, deps), rejectsWith("invalid_query"));
  await assert.rejects(deepseekSearch({ query: "q", count: 0 }, deps), rejectsWith("invalid_count"));
  await assert.rejects(deepseekSearch({ query: "q", count: MAX_SEARCH_RESULTS + 1 }, deps), rejectsWith("invalid_count"));
  assert.equal(calls.length, 0);
});

test("counts the query by Unicode code point, not UTF-16 length", async () => {
  const accepted = stubFetch({ results: [] });
  await deepseekSearch(
    { query: "😀".repeat(MAX_SEARCH_QUERY_CHARS), count: 1 },
    { apiKey: "sk-test", fetch: accepted.fetch }
  );
  assert.equal(accepted.calls.length, 1);

  const rejected = stubFetch({ results: [] });
  await assert.rejects(
    deepseekSearch(
      { query: "😀".repeat(MAX_SEARCH_QUERY_CHARS + 1) },
      { apiKey: "sk-test", fetch: rejected.fetch }
    ),
    rejectsWith("invalid_query")
  );
  assert.equal(rejected.calls.length, 0);
});

test("reports the provider error with its status and without the API key", async () => {
  const { fetch } = stubFetch({ error: "bad key" }, 401);

  await assert.rejects(deepseekSearch({ query: "q" }, { apiKey: "sk-test", fetch }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, "search_failed");
    assert.equal((error as { status?: number }).status, 401);
    assert.match(error.message, /HTTP 401 bad key/);
    assert.doesNotMatch(error.message, /sk-test/);
    return true;
  });
});

test("forwards localization without local IP validation and reports the service rejection", async () => {
  const { calls, fetch } = stubFetch(
    { error: { message: "'localization' must be a valid IP address" } },
    400
  );

  await assert.rejects(
    deepseekSearch({ query: "q", localization: " cn " }, { apiKey: "sk-test", fetch }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "search_failed");
      assert.equal((error as { status?: number }).status, 400);
      assert.match(error.message, /HTTP 400 'localization' must be a valid IP address/);
      return true;
    }
  );
  assert.equal(JSON.parse(String(calls[0]?.init.body)).localization, "cn");
});


test("reports a missing key without calling the network", async () => {
  const { calls, fetch } = stubFetch({ results: [] });

  await assert.rejects(deepseekSearch({ query: "q" }, { apiKey: "", fetch }), rejectsWith("search_unavailable"));
  assert.equal(calls.length, 0);
});

test("distinguishes a service timeout from an aborted turn", async () => {
  await assert.rejects(
    deepseekSearch({ query: "q" }, { apiKey: "sk-test", fetch: hangs(), timeoutMs: 20 }),
    rejectsWith("search_timeout")
  );

  const controller = new AbortController();
  const pending = deepseekSearch(
    { query: "q" },
    { apiKey: "sk-test", fetch: hangs(), signal: controller.signal }
  );
  controller.abort();
  await assert.rejects(pending, rejectsWith("search_aborted"));
});
