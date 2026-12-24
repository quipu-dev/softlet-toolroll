import test, { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_RESULT_CHARS,
  createComputer,
  resolveBinary,
  type AttachmentSink,
  type JsonObject
} from "./computer.ts";

const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const FAKE_DRIVER = `#!/usr/bin/env node
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const log = process.env.FAKE_CUA_LOG;
if (log) appendFileSync(log, JSON.stringify(argv) + "\\n");
const daemonFile = process.env.FAKE_CUA_DAEMON_FILE;
const daemonUp = () => daemonFile !== undefined && existsSync(daemonFile);
const command = argv[0];

if (command === "list-tools") {
  console.log("list_windows: List top-level windows");
  console.log("");
  console.log("click: Click at a point: primary button");
  console.log("bare_tool");
  process.exit(0);
}
if (command === "describe") {
  console.log("name: " + argv[1] + "\\n\\ndescription:\\nFake schema");
  process.exit(0);
}
if (command === "serve") {
  const delay = Number(process.env.FAKE_CUA_SERVE_DELAY_MS ?? 0);
  setTimeout(() => {
    if (daemonFile !== undefined) writeFileSync(daemonFile, "1");
    process.exit(0);
  }, delay);
}
if (command === "status") {
  console.log(daemonUp() ? "Cua Driver daemon is running" : "Cua Driver daemon is not running");
  process.exit(0);
}
if (command === "call") {
  let shot;
  const rest = [];
  for (let index = 1; index < argv.length; index += 1) {
    if (argv[index] === "--screenshot-out-file") {
      shot = argv[index + 1];
      index += 1;
    } else {
      rest.push(argv[index]);
    }
  }
  const tool = rest[0];
  const args = rest[1] === undefined ? {} : JSON.parse(rest[1]);
  if (tool === "fail_tool") {
    process.stderr.write("boom: refused by fake driver\\n");
    process.exit(64);
  }
  if (tool === "fail_shot_tool") {
    if (shot !== undefined) writeFileSync(shot, Buffer.from("${PNG_1X1}", "base64"));
    process.stderr.write("failed after writing a screenshot\\n");
    process.exit(65);
  }
  if (tool === "daemon_tool") {
    if (!daemonUp()) {
      process.stderr.write("Cua Driver daemon is not running on fake.sock.\\nStart it with: cua-driver serve\\n");
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, tool, args }));
    process.exit(0);
  }
  if (tool === "shot_tool") {
    if (shot !== undefined) writeFileSync(shot, Buffer.from("${PNG_1X1}", "base64"));
    console.log(
      JSON.stringify({
        tree_markdown: "- [1] button",
        screenshot_width: 1,
        screenshot_height: 1,
        screenshot_png_b64: "c2VjcmV0"
      })
    );
    process.exit(0);
  }
  if (tool === "slow_tool") {
    setTimeout(() => {
      console.log("{}");
      process.exit(0);
    }, 5000);
  } else if (tool === "huge_tool") {
    // Let the large stdout flush naturally; process.exit can cut a pipe short.
    console.log(JSON.stringify({ blob: "x".repeat(${MAX_RESULT_CHARS} + 50) }));
  } else if (tool === "raw_tool") {
    console.log("plain text output");
    process.exit(0);
  } else if (tool === "empty_tool") {
    process.exit(0);
  } else {
    console.log(JSON.stringify({ ok: true, tool, args }));
    process.exit(0);
  }
}
`;

let root: string;
let bin: string;
let log: string;
let daemonFile: string;
let previousBinEnv: string | undefined;

beforeEach(() => {
  previousBinEnv = process.env.CUA_DRIVER_BIN;
  delete process.env.CUA_DRIVER_BIN;
  root = mkdtempSync(join(tmpdir(), "computer-use-ref-"));
  bin = join(root, "cua-driver.mjs");
  writeFileSync(bin, FAKE_DRIVER);
  chmodSync(bin, 0o755);
  log = join(root, "calls.log");
  daemonFile = join(root, "daemon.up");
  process.env.FAKE_CUA_LOG = log;
  process.env.FAKE_CUA_DAEMON_FILE = daemonFile;
});

afterEach(() => {
  delete process.env.FAKE_CUA_LOG;
  delete process.env.FAKE_CUA_DAEMON_FILE;
  delete process.env.FAKE_CUA_SERVE_DELAY_MS;
  if (previousBinEnv === undefined) delete process.env.CUA_DRIVER_BIN;
  else process.env.CUA_DRIVER_BIN = previousBinEnv;
  rmSync(root, { recursive: true, force: true });
});

type SinkFixture = {
  admitted: Array<{ data: Buffer; name?: string }>;
  sink: AttachmentSink;
};

function recordingSink(): SinkFixture {
  const admitted: Array<{ data: Buffer; name?: string }> = [];
  return {
    admitted,
    sink: {
      async admit(input) {
        admitted.push(input);
        return { id: "test:1", mediaType: "image/png", bytes: input.data.length, name: input.name };
      }
    }
  };
}

function service(
  extra: {
    bin?: string;
    daemonWaitMs?: number;
    callTimeoutMs?: number;
    attachments?: AttachmentSink | null;
  } = {}
) {
  const attachments = extra.attachments === null ? undefined : (extra.attachments ?? recordingSink().sink);
  return createComputer({
    root,
    bin: extra.bin ?? bin,
    ...(attachments === undefined ? {} : { attachments }),
    ...(extra.daemonWaitMs === undefined ? {} : { daemonWaitMs: extra.daemonWaitMs }),
    ...(extra.callTimeoutMs === undefined ? {} : { callTimeoutMs: extra.callTimeoutMs })
  });
}

function logged(): string[][] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
}

function scratchFiles(): string[] {
  const scratch = join(root, ".softlet", "computer");
  return existsSync(scratch) ? readdirSync(scratch) : [];
}

test("lists the driver's tools and describes one by name", async () => {
  const computer = service();
  const listed = (await computer.run({ tool: "list" })) as {
    tools: Array<{ name: string; description?: string }>;
  };
  assert.deepEqual(listed.tools, [
    { name: "list_windows", description: "List top-level windows" },
    { name: "click", description: "Click at a point: primary button" },
    { name: "bare_tool" }
  ]);

  const described = await computer.run({ tool: " describe ", args: { name: " click " } });
  assert.equal(typeof described, "string");
  assert.match(described as string, /name: click/);
  assert.match(described as string, /Fake schema/);
});

test("passes args through and owns the screenshot handoff", async () => {
  const fixture = recordingSink();
  const computer = service({ attachments: fixture.sink });
  const result = await computer.run({
    tool: " text_tool ",
    args: { pid: 42, screenshot_out_file: "/etc/passwd" }
  });
  assert.deepEqual(result, { ok: true, tool: "text_tool", args: { pid: 42 } });
  assert.equal(fixture.admitted.length, 0);

  const call = logged()[0] ?? [];
  assert.equal(call[0], "call");
  assert.equal(call[1], "--screenshot-out-file");
  assert.ok((call[2] ?? "").includes(join(".softlet", "computer")));
  assert.equal(call[3], "text_tool");
  assert.deepEqual(JSON.parse(call[4] ?? "{}"), { pid: 42 });
});

test("admits a screenshot to the sink and keeps its bytes out of the result", async () => {
  const fixture = recordingSink();
  const computer = service({ attachments: fixture.sink });
  const result = (await computer.run({ tool: "shot_tool", args: { pid: 7 } })) as unknown as {
    kind: string;
    attachment: { id: string; mediaType: string; bytes: number; name: string };
    result: JsonObject;
  };

  assert.equal(result.kind, "image");
  assert.deepEqual(result.attachment, {
    id: "test:1",
    mediaType: "image/png",
    bytes: Buffer.from(PNG_1X1, "base64").length,
    name: "shot_tool.png"
  });
  assert.equal(result.result.tree_markdown, "- [1] button");
  assert.equal("screenshot_png_b64" in result.result, false);
  assert.equal(JSON.stringify(result).includes("c2VjcmV0"), false);

  assert.equal(fixture.admitted.length, 1);
  assert.equal(fixture.admitted[0]?.name, "shot_tool.png");
  assert.deepEqual(fixture.admitted[0]?.data, Buffer.from(PNG_1X1, "base64"));
  assert.deepEqual(scratchFiles(), []);
});

test("refuses a screenshot when no attachment sink is configured", async () => {
  const computer = service({ attachments: null });
  await assert.rejects(computer.run({ tool: "shot_tool" }), /image_store_unavailable/);
  assert.deepEqual(scratchFiles(), []);
});

test("deletes the scratch screenshot when the driver call fails", async () => {
  const computer = service();
  await assert.rejects(computer.run({ tool: "fail_shot_tool" }), /failed after writing a screenshot/);
  assert.deepEqual(scratchFiles(), []);
});

test("starts the daemon when a call reports it stopped and retries once", async () => {
  const computer = service({ daemonWaitMs: 3000 });
  const first = await computer.run({ tool: "daemon_tool", args: { pid: 9 } });
  assert.deepEqual(first, { ok: true, tool: "daemon_tool", args: { pid: 9 } });
  let commands = logged().map((entry) => entry[0]);
  assert.equal(commands.filter((command) => command === "serve").length, 1);
  assert.equal(commands.filter((command) => command === "call").length, 2);
  assert.ok(commands.includes("status"));

  const second = await computer.run({ tool: "daemon_tool", args: { pid: 10 } });
  assert.deepEqual(second, { ok: true, tool: "daemon_tool", args: { pid: 10 } });
  commands = logged().map((entry) => entry[0]);
  assert.equal(commands.filter((command) => command === "serve").length, 1);
  assert.equal(commands.filter((command) => command === "call").length, 3);
});

test("shares one daemon start between concurrent calls", async () => {
  process.env.FAKE_CUA_SERVE_DELAY_MS = "300";
  const computer = service({ daemonWaitMs: 3000 });
  const [first, second] = await Promise.all([
    computer.run({ tool: "daemon_tool", args: { pid: 1 } }),
    computer.run({ tool: "daemon_tool", args: { pid: 2 } })
  ]);
  assert.deepEqual(first, { ok: true, tool: "daemon_tool", args: { pid: 1 } });
  assert.deepEqual(second, { ok: true, tool: "daemon_tool", args: { pid: 2 } });
  const commands = logged().map((entry) => entry[0]);
  assert.equal(commands.filter((command) => command === "serve").length, 1);
  assert.equal(commands.filter((command) => command === "call").length, 4);
});

test("reports an unavailable daemon when the auto-start never comes up", async () => {
  delete process.env.FAKE_CUA_DAEMON_FILE;
  const computer = service({ daemonWaitMs: 80 });
  await assert.rejects(computer.run({ tool: "daemon_tool" }), /cua_driver_unavailable/);
});

test("surfaces driver errors and validates input before calling the driver", async () => {
  const computer = service();
  await assert.rejects(computer.run({ tool: "fail_tool" }), /boom: refused by fake driver/);
  await assert.rejects(computer.run({}), /tool_required/);
  await assert.rejects(computer.run({ tool: "   " }), /tool_required/);
  await assert.rejects(computer.run({ tool: "-bad" }), /invalid_tool/);
  await assert.rejects(computer.run({ tool: "has space" }), /invalid_tool/);
  await assert.rejects(computer.run({ tool: "text_tool", args: [] }), /args_must_be_object/);
  await assert.rejects(computer.run({ tool: "text_tool", args: null }), /args_must_be_object/);
  await assert.rejects(computer.run({ tool: "text_tool", args: "x" }), /args_must_be_object/);
  await assert.rejects(computer.run({ tool: "describe" }), /args.name_required/);
  await assert.rejects(computer.run({ tool: "describe", args: { name: 42 } }), /args.name_required/);
  await assert.rejects(computer.run({ tool: "describe", args: { name: "-bad" } }), /invalid_tool/);
  assert.equal(logged().length, 1);
});

test("reports a missing or non-executable driver binary", async () => {
  const missing = service({ bin: join(root, "missing-cua-driver") });
  await assert.rejects(missing.run({ tool: "list_windows" }), /cua_driver_not_found/);
  await assert.rejects(missing.run({ tool: "list" }), /cua_driver_not_found/);

  const notExecutable = join(root, "cua-driver.txt");
  writeFileSync(notExecutable, "not a program");
  const refused = service({ bin: notExecutable });
  await assert.rejects(refused.run({ tool: "list_windows" }), /cua_driver_spawn_failed/);
});

test("honours CUA_DRIVER_BIN when no binary is passed", async () => {
  process.env.CUA_DRIVER_BIN = ` ${bin} `;
  assert.equal(resolveBinary(), bin);
  const computer = createComputer({ root, attachments: recordingSink().sink });
  const result = await computer.run({ tool: "text_tool", args: { pid: 1 } });
  assert.deepEqual(result, { ok: true, tool: "text_tool", args: { pid: 1 } });
});

test("parses non-JSON and empty output and truncates oversized results", async () => {
  const computer = service();
  assert.equal(await computer.run({ tool: "raw_tool" }), "plain text output");
  assert.deepEqual(await computer.run({ tool: "empty_tool" }), {});

  const huge = (await computer.run({ tool: "huge_tool" })) as unknown as {
    truncated: boolean;
    output: string;
    note: string;
  };
  assert.equal(huge.truncated, true);
  assert.equal(huge.output.length, MAX_RESULT_CHARS);
  assert.ok(huge.output.startsWith('{"blob":"xxx'));
  assert.match(huge.note, /截断/);
});

test("times out a slow call and cleans up its scratch path", async () => {
  const computer = service({ callTimeoutMs: 100 });
  const started = Date.now();
  await assert.rejects(computer.run({ tool: "slow_tool" }), (error: Error) => {
    assert.match(error.message, /^cua_timeout: slow_tool/);
    return true;
  });
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(scratchFiles(), []);
});

test("aborts an in-flight call when the caller's signal fires", async () => {
  const computer = service();
  const controller = new AbortController();
  const pending = computer.run({ tool: "slow_tool" }, controller.signal);
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending, /aborted/);
  assert.deepEqual(scratchFiles(), []);
});
