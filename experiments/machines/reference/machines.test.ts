import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HINT,
  HEADER,
  compareNames,
  parseDescription,
  renderLocalResources,
  scanMachines,
  splitFrontmatter
} from "./machines.ts";

async function withRoot<T>(resources: Record<string, string>, run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "machines-ref-"));
  try {
    for (const [name, text] of Object.entries(resources)) {
      const dir = join(root, "machines", name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "RESOURCE.md"), text);
    }
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("reads plain, quoted and block scalar descriptions", () => {
  assert.equal(parseDescription(["description: 本机索引"]), "本机索引");
  assert.equal(parseDescription(['description: "带 \\"引号\\" 的值"']), '带 "引号" 的值');
  assert.equal(parseDescription(["description: 'it''s local'"]), "it's local");
  assert.equal(parseDescription(["description: >", "  one", "  two"]), "one two");
  assert.equal(parseDescription(["description: |", "  one", "  two"]), "one two");
  assert.equal(parseDescription(["description: value # comment"]), "value");
});

test("ignores other keys, duplicate keys and absent or empty descriptions", () => {
  assert.equal(parseDescription(["title: x"]), undefined);
  assert.equal(parseDescription(["description:   "]), undefined);
  assert.equal(parseDescription(["description: first", "description: second"]), "first");
});

test("handles CRLF and BOM", () => {
  const split = splitFrontmatter("\uFEFF---\r\ndescription: hi\r\n---\r\nbody");
  assert.deepEqual(split?.yaml, ["description: hi"]);
  assert.equal(split?.body, "body");
  assert.equal(splitFrontmatter("no frontmatter"), undefined);
  assert.equal(splitFrontmatter("---\ndescription: unclosed\n"), undefined);
});

test("returns nothing when machines/ does not exist", async () => {
  await withRoot({}, async (root) => {
    assert.deepEqual(await scanMachines(root), []);
  });
});

test("skips non-directories, missing declarations and malformed declarations", async () => {
  await withRoot(
    {
      valid: "---\ndescription: 可用资源\n---\n",
      "no-frontmatter": "正文\n",
      "no-description": "---\ntitle: x\n---\n",
      "empty-description": '---\ndescription: ""\n---\n'
    },
    async (root) => {
      await writeFile(join(root, "machines", "plain-file.txt"), "x");
      await mkdir(join(root, "machines", "no-declaration"));
      assert.deepEqual(await scanMachines(root), [
        { name: "valid", description: "可用资源", path: "machines/valid/RESOURCE.md" }
      ]);
    }
  );
});

test("sorts by Unicode code point, independent of locale", async () => {
  await withRoot(
    {
      b: "---\ndescription: b\n---\n",
      A: "---\ndescription: A\n---\n",
      "\uE000": "---\ndescription: private\n---\n",
      "😀": "---\ndescription: astral\n---\n"
    },
    async (root) => {
      const names = (await scanMachines(root)).map((resource) => resource.name);
      assert.deepEqual(names, ["A", "b", "\uE000", "😀"]);
    }
  );
  assert.ok(compareNames("a", "b") < 0);
  assert.equal(compareNames("a", "a"), 0);
});

test("folds a multiline description into one summary line", async () => {
  await withRoot({ wrapped: "---\ndescription: >\n  first line\n  second line\n---\n" }, async (root) => {
    const [resource] = await scanMachines(root);
    assert.equal(resource?.description, "first line second line");
  });
});

test("does not probe the data a declaration points at and does not write", async () => {
  await withRoot(
    { missing: "---\ndescription: 数据缺失也照常列出\n---\n数据：`machines/missing/data.db`\n" },
    async (root) => {
      const first = await scanMachines(root);
      assert.equal(first.length, 1);
      const second = await scanMachines(root);
      assert.deepEqual(second, first);
      const declaration = await readFile(join(root, "machines", "missing", "RESOURCE.md"), "utf8");
      assert.match(declaration, /数据缺失也照常列出/);
    }
  );
});

test("renders the fixed summary block with no trailing newline", () => {
  const text = renderLocalResources([
    { name: "depgraph", description: "依赖图", path: "machines/depgraph/RESOURCE.md" }
  ]);
  assert.equal(text, [HEADER, HINT, "- depgraph: 依赖图"].join("\n"));
  assert.ok(!text.endsWith("\n"));
});

test("renders nothing when there are no resources", () => {
  assert.equal(renderLocalResources([]), "");
});
