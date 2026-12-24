/**
 * Opt-in live check for the DeepSeek fetch capability.
 *
 * It makes one billed fetch call. Run it only when a DeepSeek key and a target
 * URL are available; it is not part of the deterministic tests.
 */
import { deepseekFetch } from "../reference/fetch.ts";

const apiKey = process.env.DEEPSEEK_API_KEY?.trim() ?? "";
const url = process.env.DEEPSEEK_FETCH_URL?.trim() ?? "";
if (apiKey === "" || url === "") {
  console.error("DEEPSEEK_API_KEY and DEEPSEEK_FETCH_URL are required; no request was made.");
  process.exit(1);
}

try {
  const page = await deepseekFetch({ url }, { apiKey });
  const budget =
    page.contentTruncated === true
      ? "truncated at budget"
      : "under budget; truncation not exercised";
  console.log(`fetch: ${page.title}, ${page.content.length} chars, ${budget}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
