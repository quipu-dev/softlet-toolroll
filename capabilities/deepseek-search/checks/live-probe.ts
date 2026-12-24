/**
 * Opt-in live check for the DeepSeek search capability.
 *
 * It makes one billed search call. Run it only when a DeepSeek key is
 * available in the environment; it is not part of the deterministic tests.
 */
import { deepseekSearch } from "../reference/search.ts";

const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
if (apiKey === "") {
  console.error("DEEPSEEK_API_KEY is required; no request was made.");
  process.exit(1);
}

try {
  const search = await deepseekSearch(
    { query: "DeepSeek API documentation", count: 1 },
    { apiKey },
  );
  const first = search.results[0];
  console.log(`search: ${search.results.length} result(s)`);
  if (first === undefined) {
    console.error(search.note ?? "search returned no results.");
    process.exitCode = 1;
  } else {
    console.log(`search first: ${first.title} <${first.url}>`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
