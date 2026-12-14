/**
 * Opt-in live check for the two DeepSeek web tools.
 *
 * It makes one billed search call and, when that returns a URL, one billed
 * fetch call. Run it only when a DeepSeek key is available in the environment;
 * it is not part of the deterministic test suite.
 */
import { deepseekSearch } from "./search/search.ts";
import { deepseekFetch } from "./fetch/fetch.ts";

const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
if (apiKey === "") {
  console.error("DEEPSEEK_API_KEY is required; no request was made.");
  process.exit(1);
}

try {
  const search = await deepseekSearch({ query: "DeepSeek API documentation", count: 1 }, { apiKey });
  const first = search.results[0];
  console.log(`search: ${search.results.length} result(s)`);
  if (first === undefined || first.url === "") {
    console.error(search.note ?? "search returned no result URL; fetch was skipped.");
    process.exitCode = 1;
  } else {
    console.log(`search first: ${first.title} <${first.url}>`);
    const page = await deepseekFetch({ url: first.url }, { apiKey });
    const budget =
      page.contentTruncated === true ? "truncated at budget" : "under budget; truncation not exercised";
    console.log(`fetch: ${page.title}, ${page.content.length} chars, ${budget}`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
