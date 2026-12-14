import test from "node:test";
import assert from "node:assert/strict";
import {
  DEEPSEEK_FETCH_PATH,
  MAX_FETCH_CONTENT_CHARS,
  MAX_FETCH_URL_CHARS,
  deepseekFetch
} from "./fetch.ts";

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

test("posts the documented request and returns the Markdown page", async () => {
  const { calls, fetch } = stubFetch({
    title: "Example article",
    content: "# Example article\n\nBody."
  });
  const page = await deepseekFetch({ url: "https://example.com/article" }, { apiKey: "sk-test", fetch });

  const [call] = calls;
  assert.equal(call?.url, `https://api.deepseek.com${DEEPSEEK_FETCH_PATH}`);
  assert.equal(call?.init.method, "POST");
  assert.equal((call?.init.headers as Record<string, string>).authorization, "Bearer sk-test");
  assert.deepEqual(JSON.parse(String(call?.init.body)), { url: "https://example.com/article" });
  assert.deepEqual(page, {
    url: "https://example.com/article",
    title: "Example article",
    content: "# Example article\n\nBody."
  });
});

test("truncates a page that would exceed the page budget", async () => {
  const { fetch } = stubFetch({
    title: "t",
    content: "x".repeat(MAX_FETCH_CONTENT_CHARS + 10)
  });
  const page = await deepseekFetch({ url: "https://example.com/long" }, { apiKey: "sk-test", fetch });

  assert.equal(page.content.length, MAX_FETCH_CONTENT_CHARS);
  assert.equal(page.contentTruncated, true);
});

test("keeps a page whose body is missing as empty strings", async () => {
  const { fetch } = stubFetch({ title: "" });
  const page = await deepseekFetch({ url: "https://example.com/empty" }, { apiKey: "sk-test", fetch });

  assert.deepEqual(page, { url: "https://example.com/empty", title: "", content: "" });
});

test("reports why the page could not be read", async () => {
  const { fetch } = stubFetch({ error: { message: "no content" } }, 404);

  await assert.rejects(deepseekFetch({ url: "https://example.com/a" }, { apiKey: "sk-test", fetch }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal((error as { code?: string }).code, "fetch_failed");
    assert.equal((error as { status?: number }).status, 404);
    assert.match(error.message, /HTTP 404 no content/);
    assert.match(error.message, /没有取到可用的网页内容/);
    return true;
  });
});

test("refuses URLs the endpoint would reject before calling the network", async () => {
  const { calls, fetch } = stubFetch({});
  const deps = { apiKey: "sk-test", fetch };
  const cases: [string, string][] = [
    ["  ", "url_required"],
    ["example.com/a", "invalid_url"],
    ["ftp://example.com/a", "invalid_url"],
    ["https://user:pass@example.com/a", "invalid_url"],
    [`https://example.com/${"a".repeat(MAX_FETCH_URL_CHARS)}`, "invalid_url"]
  ];

  for (const [url, code] of cases) {
    await assert.rejects(deepseekFetch({ url }, deps), rejectsWith(code));
  }
  assert.equal(calls.length, 0);
});

test("reports a missing key without calling the network", async () => {
  const { calls, fetch } = stubFetch({});

  await assert.rejects(deepseekFetch({ url: "https://example.com/a" }, { apiKey: "", fetch }), rejectsWith("fetch_unavailable"));
  assert.equal(calls.length, 0);
});

test("distinguishes a service timeout from an aborted turn", async () => {
  await assert.rejects(
    deepseekFetch({ url: "https://example.com/a" }, { apiKey: "sk-test", fetch: hangs(), timeoutMs: 20 }),
    rejectsWith("fetch_timeout")
  );

  const controller = new AbortController();
  const pending = deepseekFetch(
    { url: "https://example.com/a" },
    { apiKey: "sk-test", fetch: hangs(), signal: controller.signal }
  );
  controller.abort();
  await assert.rejects(pending, rejectsWith("fetch_aborted"));
});
