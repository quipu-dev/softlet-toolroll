/**
 * Reference implementation of the machines discovery (spec 1.0, layer 1).
 *
 * Given a project root, enumerate `machines/<name>/RESOURCE.md`, read the one
 * machine-readable field `description`, and return a deterministic summary set.
 * Pure read: no availability probe, no cache, no filter, no write-back.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Directory that holds resource subdirectories, relative to the project root. */
export const MACHINES_DIR = "machines";

/** Fixed declaration file name. */
export const DECLARATION_FILE = "RESOURCE.md";

/** Fixed section header of the summary channel. */
export const HEADER = "## Local resources";

/** Fixed instruction line of the summary channel. */
export const HINT =
  "Read machines/<name>/RESOURCE.md when a task depends on a resource; the list is only an index.";

const BOM = "\uFEFF";
const FENCE = "---";
const END = "...";

export type MachineResource = { name: string; description: string; path: string };

/** Collapse every whitespace run so a description can be injected as one line. */
export function normalizeDescription(value: string): string {
  return String(value).replace(/\s+/g, " ").trim();
}

/** Split a declaration into its frontmatter block and its free body. */
export function splitFrontmatter(text: string): { yaml: string[]; body: string } | undefined {
  if (typeof text !== "string") return undefined;
  const source = text.startsWith(BOM) ? text.slice(1) : text;
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trimEnd() !== FENCE) return undefined;
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]?.trimEnd();
    if (line === FENCE || line === END) {
      return { yaml: lines.slice(1, index), body: lines.slice(index + 1).join("\n") };
    }
  }
  return undefined;
}

/** Whether a line continues the current top-level scalar rather than starting a key. */
function isContinuation(line: string): boolean {
  return line.trim() === "" || /^\s/.test(line);
}

/** Index of the closing quote, skipping doubled single quotes and backslash escapes. */
function findClosingQuote(text: string, quote: string): number {
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote === "\"" && char === "\\") {
      index += 1;
      continue;
    }
    if (char !== quote) continue;
    if (quote === "'" && text[index + 1] === "'") {
      index += 1;
      continue;
    }
    return index;
  }
  return -1;
}

/** Decode one double-quoted scalar body, falling back to a literal read on invalid escapes. */
function readDoubleQuoted(inner: string): string {
  try {
    return JSON.parse(`"${inner.replace(/\n/g, "\\n")}"`) as string;
  } catch {
    return inner.replace(/\\(.)/g, "$1");
  }
}

/** Assemble a literal (`|`) or folded (`>`) block scalar from its continuation lines. */
function readBlockScalar(indicator: string, continuation: string[], keyIndent: number): string {
  const indents = continuation
    .filter((line) => line.trim() !== "")
    .map((line) => line.length - line.trimStart().length);
  const declared = /\d/.exec(indicator);
  const indent =
    declared === null ? (indents.length > 0 ? Math.min(...indents) : keyIndent + 2) : Number(declared[0]);
  const stripped = continuation.map((line) => {
    const width = line.length - line.trimStart().length;
    return line.slice(Math.min(indent, width));
  });
  return indicator.startsWith(">")
    ? stripped
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .join(" ")
    : stripped.join("\n");
}

/** Parse a scalar in any supported style. */
function parseScalar(raw: string, continuation: string[]): string {
  const value = raw.trim();
  if (value.startsWith("|") || value.startsWith(">")) {
    return readBlockScalar(value, continuation, raw.length - raw.trimStart().length);
  }
  if (value.startsWith("\"") || value.startsWith("'")) {
    const quote = value[0] as string;
    const rest = value.slice(1);
    const close = findClosingQuote(rest, quote);
    const inner = close === -1 ? [rest, ...continuation.map((line) => line.trim())].join(" ") : rest.slice(0, close);
    return quote === "\"" ? readDoubleQuoted(inner) : inner.replaceAll("''", "'");
  }
  // Plain scalar: a comment starts at " #", and indented lines fold with a space.
  const withoutComment = value.replace(/\s+#.*$/s, "");
  const extra = continuation.map((line) => line.trim()).filter((line) => line !== "");
  return [withoutComment, ...extra].join(" ");
}

/** Extract `description` from frontmatter lines; undefined when absent or empty. */
export function parseDescription(yamlLines: readonly string[]): string | undefined {
  let index = 0;
  while (index < yamlLines.length) {
    const line = yamlLines[index] as string;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      index += 1;
      continue;
    }
    if (/^\s/.test(line)) {
      index += 1;
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)[ \t]*:(.*)$/.exec(line);
    if (match === null) {
      index += 1;
      continue;
    }
    let end = index + 1;
    while (end < yamlLines.length && isContinuation(yamlLines[end] as string)) end += 1;
    if (match[1] === "description") {
      const value = normalizeDescription(parseScalar(match[2] as string, yamlLines.slice(index + 1, end)));
      // YAML forbids duplicate keys; take the first declaration, the one a reader sees first.
      return value === "" ? undefined : value;
    }
    index = end;
  }
  return undefined;
}

/** Compare names by Unicode code point: independent of host locale and UTF-16 layout. */
export function compareNames(left: string, right: string): number {
  const leftPoints = Array.from(left);
  const rightPoints = Array.from(right);
  const shared = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < shared; index += 1) {
    const a = leftPoints[index]?.codePointAt(0) ?? 0;
    const b = rightPoints[index]?.codePointAt(0) ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return leftPoints.length - rightPoints.length;
}

/** Read the description of one declaration file, or undefined when unusable. */
async function readDeclaredDescription(file: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return undefined;
  }
  const split = splitFrontmatter(text);
  if (split === undefined) return undefined;
  return parseDescription(split.yaml);
}

/** Scan one project root for declarations, ordered by name by Unicode code point. */
export async function scanMachines(projectRoot: string): Promise<MachineResource[]> {
  const root = join(projectRoot, MACHINES_DIR);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const resources: MachineResource[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = `${MACHINES_DIR}/${entry.name}/${DECLARATION_FILE}`;
    const description = await readDeclaredDescription(join(projectRoot, path));
    if (description === undefined) continue;
    resources.push({ name: entry.name, description, path });
  }
  return resources.sort((left, right) => compareNames(left.name, right.name));
}

/** Render the fixed summary block; an empty string when there is nothing to inject. */
export function renderLocalResources(resources: readonly MachineResource[]): string {
  if (resources.length === 0) return "";
  return [
    HEADER,
    HINT,
    ...resources.map((resource) => `- ${resource.name}: ${resource.description}`)
  ].join("\n");
}
