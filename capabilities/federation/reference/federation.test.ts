import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  announceCell,
  announcementPath,
  askPeer,
  buildStatus,
  cellsDir,
  checkPeers,
  effectivePeers,
  federationPath,
  fetchPeerStatus,
  gitState,
  lastSeenPath,
  parsePeerAddress,
  peerKey,
  readLastSeen,
  readPeerTable,
  removeAnnouncement,
  resolvePeer,
  scanAnnouncements,
  selfIdentity,
  sendPeerMessage,
  sourceFingerprint,
  stateHome,
  writeLastSeen,
  writePeerTable,
  type Announcement,
  type FederationStatus,
  type Peer,
  type SelfIdentity
} from "./federation.ts";
import { federationEnvelope, parseOrigin } from "./origin.ts";

const scratch: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ID_C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SELF: SelfIdentity = { id: "11111111-1111-4111-8111-111111111111", name: "self", address: "http://127.0.0.1:4300" };

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
    cwd,
    encoding: "utf8"
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

function statusBody(overrides: Partial<FederationStatus> = {}): FederationStatus {
  return {
    id: ID_A,
    cell: "alpha",
    revision: 3,
    git: { head: "a".repeat(40), dirty: false },
    fingerprint: "sha256:one",
    ...overrides
  };
}

async function serveStatus(body: unknown, status = 200): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("server has no address");
  return `http://127.0.0.1:${address.port}`;
}

async function serveChat(handler: (res: ServerResponse) => void, status = 200): Promise<string> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
    handler(res);
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

function writeAnnouncement(dir: string, record: Partial<Announcement> & { id: string; pid: number }): void {
  mkdirSync(dir, { recursive: true });
  const full: Announcement = {
    name: "alpha",
    address: "http://127.0.0.1:4100",
    root: "/tmp/cell",
    startedAt: "2026-12-15T00:00:00Z",
    ...record
  };
  writeFileSync(announcementPath(dir, full.id, full.pid), JSON.stringify(full));
}

// ---------------------------------------------------------------------------

test("parsePeerAddress normalizes a loopback http address", () => {
  assert.deepEqual(parsePeerAddress("http://127.0.0.1:4100/"), { ok: true, address: "http://127.0.0.1:4100" });
  assert.deepEqual(parsePeerAddress("http://localhost:4100"), { ok: true, address: "http://localhost:4100" });
  assert.deepEqual(parsePeerAddress("http://[::1]:4100"), { ok: true, address: "http://[::1]:4100" });
});

test("parsePeerAddress refuses remote hosts, credentials, paths and other schemes", () => {
  for (const raw of [
    "http://192.168.1.5:4100",
    "https://127.0.0.1:4100",
    "http://user:pass@127.0.0.1:4100",
    "http://127.0.0.1:4100/api",
    "http://127.0.0.1:4100?x=1",
    "not a url",
    ""
  ]) {
    assert.equal(parsePeerAddress(raw).ok, false, raw);
  }
  assert.equal(parsePeerAddress(4100).ok, false);
});

test("readPeerTable treats a missing table as an empty topology, not an error", () => {
  const root = tempDir("softlet-federation-");
  assert.deepEqual(readPeerTable(federationPath(root)), { peers: [], missing: true, errors: [] });
});

test("readPeerTable reads a table written by writePeerTable, with ids and repeated names", () => {
  const root = tempDir("softlet-federation-");
  const peers: Peer[] = [
    { id: ID_A, name: "lab", address: "http://127.0.0.1:4101" },
    { id: ID_B, name: "lab", address: "http://127.0.0.1:4102" },
    { name: "legacy", address: "http://127.0.0.1:4103" }
  ];
  writePeerTable(federationPath(root), peers);
  const table = readPeerTable(federationPath(root));
  assert.equal(table.missing, false);
  assert.deepEqual(table.errors, []);
  assert.deepEqual(table.peers, peers);
});

test("readPeerTable reports every invalid entry instead of dropping it silently", () => {
  const root = tempDir("softlet-federation-");
  const file = join(root, "federation.json");
  writeFileSync(
    file,
    JSON.stringify({
      peers: [
        { id: ID_A, name: "ok", address: "http://127.0.0.1:4100" },
        { id: ID_A, name: "dup-id", address: "http://127.0.0.1:4101" },
        { id: "not-a-uuid", name: "bad-id", address: "http://127.0.0.1:4102" },
        { name: "remote", address: "http://10.0.0.2:4100" },
        { name: "", address: "http://127.0.0.1:4103" },
        "nope"
      ]
    })
  );
  const table = readPeerTable(file);
  assert.deepEqual(table.peers, [{ id: ID_A, name: "ok", address: "http://127.0.0.1:4100" }]);
  assert.equal(table.errors.length, 5);
});

test("readPeerTable reports a non-array or corrupt table", () => {
  const root = tempDir("softlet-federation-");
  const file = join(root, "federation.json");
  writeFileSync(file, JSON.stringify({ peers: "alpha" }));
  assert.equal(readPeerTable(file).errors.length, 1);
  writeFileSync(file, "{");
  assert.equal(readPeerTable(file).errors.length, 1);
});

test("sourceFingerprint covers sources and catalog, not memory or traces", () => {
  const root = tempDir("softlet-federation-");
  mkdirSync(join(root, "packages", "app"), { recursive: true });
  mkdirSync(join(root, "catalog"), { recursive: true });
  mkdirSync(join(root, "data"), { recursive: true });
  writeFileSync(join(root, "packages", "app", "index.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "catalog", "app.md"), "# app\n");
  const first = sourceFingerprint(root);

  writeFileSync(join(root, "data", "session.jsonl"), "{}\n");
  assert.equal(sourceFingerprint(root), first);

  writeFileSync(join(root, "packages", "app", "index.ts"), "export const a = 2;\n");
  const second = sourceFingerprint(root);
  assert.notEqual(second, first);

  writeFileSync(join(root, "catalog", "app.md"), "# app\nmore\n");
  assert.notEqual(sourceFingerprint(root), second);
});

test("gitState reports git head and dirty state, and nulls outside a repository", async () => {
  const plain = tempDir("softlet-federation-");
  assert.deepEqual(await gitState(plain), { head: null, dirty: null });

  const repo = tempDir("softlet-federation-");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-qm", "init");
  const clean = await gitState(repo);
  assert.match(clean.head ?? "", /^[0-9a-f]{40}$/);
  assert.equal(clean.dirty, false);

  writeFileSync(join(repo, "a.txt"), "b\n");
  assert.equal((await gitState(repo)).dirty, true);
});

test("buildStatus builds the status a peer reads", async () => {
  const root = tempDir("softlet-federation-");
  mkdirSync(join(root, "packages"), { recursive: true });
  writeFileSync(join(root, "packages", "a.ts"), "a\n");
  const status = await buildStatus(root, { id: ID_A, cell: "alpha", revision: 7 });
  assert.equal(status.id, ID_A);
  assert.equal(status.cell, "alpha");
  assert.equal(status.revision, 7);
  assert.match(status.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(status.git, { head: null, dirty: null });
});

test("stateHome and cellsDir resolve the machine state directory from env", () => {
  assert.equal(stateHome({ SOFTLET_STATE_HOME: "/x/state" } as NodeJS.ProcessEnv), "/x/state");
  assert.equal(stateHome({ XDG_STATE_HOME: "/x/xdg" } as NodeJS.ProcessEnv), "/x/xdg/softlet");
  assert.match(stateHome({} as NodeJS.ProcessEnv), /\.local[\\/]state[\\/]softlet$/);
  assert.equal(cellsDir({ SOFTLET_STATE_HOME: "/x/state" } as NodeJS.ProcessEnv), "/x/state/cells");
});

test("announceCell writes this process's record, removes its own dead-pid ghost and reports a live duplicate id", () => {
  const dir = tempDir("softlet-announce-");
  writeAnnouncement(dir, { id: ID_A, pid: 999_999 });
  const record: Announcement = {
    id: ID_A,
    name: "alpha",
    address: "http://127.0.0.1:4100",
    pid: process.pid,
    root: "/tmp/alpha",
    startedAt: "2026-12-15T00:00:00Z"
  };
  const first = announceCell(dir, record);
  assert.deepEqual(first.conflicts, []);
  assert.equal(existsSync(announcementPath(dir, ID_A, 999_999)), false);
  assert.deepEqual(JSON.parse(readFileSync(first.file, "utf8")), record);

  // A second live process with the same id is a conflict, not an overwrite.
  const other = announceCell(dir, { ...record, pid: 123456, name: "copy" });
  assert.equal(other.conflicts.length, 1);
  assert.ok(other.conflicts[0]?.includes(ID_A));
  assert.equal(existsSync(first.file), true);

  removeAnnouncement(dir, ID_A, process.pid);
  assert.equal(existsSync(first.file), false);
  removeAnnouncement(dir, ID_A, process.pid);
});

test("scanAnnouncements reads live announcements, ignores dead pids, reports bad files and duplicate ids", () => {
  const dir = tempDir("softlet-announce-");
  const alive = (): boolean => true;
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "alpha", address: "http://127.0.0.1:4101" });
  writeAnnouncement(dir, { id: ID_B, pid: 12, name: "beta", address: "http://127.0.0.1:4102" });
  writeAnnouncement(dir, { id: ID_C, pid: 13, name: "ghost", address: "http://127.0.0.1:4103" });
  writeFileSync(join(dir, "bad.json"), "{");

  const live = scanAnnouncements(dir, { alive: (pid) => pid !== 13 });
  assert.deepEqual(live.records.map((record) => record.name), ["alpha", "beta"]);
  assert.equal(live.errors.length, 1);
  assert.deepEqual(live.conflicts, []);

  // Duplicate live id: both dropped and named.
  writeAnnouncement(dir, { id: ID_A, pid: 21, name: "copy", address: "http://127.0.0.1:4109" });
  const duplicate = scanAnnouncements(dir, { alive });
  assert.ok(duplicate.conflicts.some((line) => line.includes(ID_A)));
  assert.equal(duplicate.records.some((record) => record.id === ID_A), false);

  // Same address under two ids is also a conflict.
  writeAnnouncement(dir, { id: ID_C, pid: 22, name: "clash", address: "http://127.0.0.1:4102" });
  const clash = scanAnnouncements(dir, { alive: (pid) => pid !== 21 && pid !== 13 });
  assert.ok(clash.conflicts.some((line) => line.includes("4102")));
});

test("scanAnnouncements allows the same name on two cells", () => {
  const dir = tempDir("softlet-announce-");
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "lab", address: "http://127.0.0.1:4101" });
  writeAnnouncement(dir, { id: ID_B, pid: 12, name: "lab", address: "http://127.0.0.1:4102" });
  const scan = scanAnnouncements(dir, { alive: () => true });
  assert.deepEqual(scan.conflicts, []);
  assert.equal(scan.records.length, 2);
});

test("effectivePeers never lists the cell itself, even though it announces itself", () => {
  const root = tempDir("softlet-federation-");
  const dir = tempDir("softlet-announce-");
  writeFileSync(join(root, "agent.json"), JSON.stringify({ name: "self", id: ID_A }));
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "self", address: "http://127.0.0.1:4100" });
  writeAnnouncement(dir, { id: ID_B, pid: 12, name: "beta", address: "http://127.0.0.1:4102" });
  const effective = effectivePeers(root, { cellsDirectory: dir, alive: () => true });
  assert.deepEqual(effective.peers.map((peer) => peer.name), ["beta"]);
  assert.deepEqual(effective.announcements.map((record) => record.name), ["beta"]);
});

test("effectivePeers discovers announced cells with no table at all", () => {
  const root = tempDir("softlet-federation-");
  const dir = tempDir("softlet-announce-");
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "alpha", address: "http://127.0.0.1:4101" });
  const effective = effectivePeers(root, { cellsDirectory: dir, alive: () => true });
  assert.deepEqual(effective.peers, [
    { id: ID_A, name: "alpha", address: "http://127.0.0.1:4101", source: "discovered" }
  ]);
});

test("effectivePeers lets the explicit table override an announced address by id or unique name", () => {
  const root = tempDir("softlet-federation-");
  const dir = tempDir("softlet-announce-");
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "alpha", address: "http://127.0.0.1:4101" });
  writeAnnouncement(dir, { id: ID_B, pid: 12, name: "beta", address: "http://127.0.0.1:4102" });
  writePeerTable(federationPath(root), [
    { id: ID_A, name: "alpha-pinned", address: "http://127.0.0.1:5001" },
    { name: "beta", address: "http://127.0.0.1:5002" },
    { name: "manual", address: "http://127.0.0.1:5003" }
  ]);
  const effective = effectivePeers(root, { cellsDirectory: dir, alive: () => true });
  const byName = new Map(effective.peers.map((peer) => [peer.name, peer]));
  assert.deepEqual(byName.get("alpha-pinned"), {
    id: ID_A,
    name: "alpha-pinned",
    address: "http://127.0.0.1:5001",
    source: "both"
  });
  assert.deepEqual(byName.get("beta"), {
    id: ID_B,
    name: "beta",
    address: "http://127.0.0.1:5002",
    source: "both"
  });
  assert.deepEqual(byName.get("manual"), { name: "manual", address: "http://127.0.0.1:5003", source: "table" });
  assert.deepEqual(effective.conflicts, []);
});

test("effectivePeers reports an ambiguous explicit name instead of guessing", () => {
  const root = tempDir("softlet-federation-");
  const dir = tempDir("softlet-announce-");
  writeAnnouncement(dir, { id: ID_A, pid: 11, name: "lab", address: "http://127.0.0.1:4101" });
  writeAnnouncement(dir, { id: ID_B, pid: 12, name: "lab", address: "http://127.0.0.1:4102" });
  writePeerTable(federationPath(root), [{ name: "lab", address: "http://127.0.0.1:5001" }]);
  const effective = effectivePeers(root, { cellsDirectory: dir, alive: () => true });
  assert.equal(effective.conflicts.length, 1);
  assert.ok(effective.conflicts[0]?.includes("id"));
  assert.deepEqual(effective.peers.map((peer) => peer.id), [ID_A, ID_B]);
});

test("fetchPeerStatus reads a peer's status and checks identity by id, not by label", async () => {
  const address = await serveStatus(statusBody());
  const ok = await fetchPeerStatus(address, { expectedId: ID_A });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.status.fingerprint, "sha256:one");

  const renamed = await serveStatus(statusBody({ cell: "renamed" }));
  const byId = await fetchPeerStatus(renamed, { expectedId: ID_A });
  assert.equal(byId.ok, true);

  const wrongId = await fetchPeerStatus(address, { expectedId: ID_B });
  assert.equal(wrongId.ok, false);
  if (!wrongId.ok) assert.ok(wrongId.error.includes("id 不匹配"));

  const wrongName = await fetchPeerStatus(address, { expectedName: "beta" });
  assert.equal(wrongName.ok, false);
  if (!wrongName.ok) assert.ok(wrongName.error.includes("名称不匹配"));

  const missing = await serveStatus({ error: "not_found" }, 404);
  assert.deepEqual(await fetchPeerStatus(missing), { ok: false, error: "HTTP 404" });

  const garbage = await serveStatus("<html>");
  assert.equal((await fetchPeerStatus(garbage)).ok, false);
});

test("fetchPeerStatus reports an unreachable peer as an error", async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  const port = address.port;
  await new Promise<void>((done) => server.close(() => done()));
  const result = await fetchPeerStatus(`http://127.0.0.1:${port}`, { timeoutMs: 500 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(result.error.length > 0);
});

test("checkPeers tracks first look, unchanged, changed and keeps the last fingerprint while unreachable", async () => {
  const alpha = await serveStatus(statusBody({ id: ID_A, cell: "alpha", fingerprint: "sha256:one" }));
  const peers: Peer[] = [{ id: ID_A, name: "alpha", address: alpha }];
  assert.equal(peerKey(peers[0] ?? { name: "" }), ID_A);

  const first = await checkPeers(peers, {});
  assert.equal(first.observations[0]?.id, ID_A);
  assert.equal(first.observations[0]?.name, "alpha");
  assert.equal(first.observations[0]?.reachable, true);
  assert.equal(first.observations[0]?.changed, null);
  assert.equal(first.observations[0]?.firstSeen, true);
  assert.equal(first.observations[0]?.fingerprint, "sha256:one");
  assert.deepEqual(first.seen, { [ID_A]: "sha256:one" });

  const again = await checkPeers(peers, first.seen);
  assert.equal(again.observations[0]?.changed, false);
  assert.equal(again.observations[0]?.firstSeen, false);
  assert.equal(again.observations[0]?.previous, "sha256:one");

  const newBody = statusBody({ id: ID_A, cell: "renamed", fingerprint: "sha256:two" });
  const changedAddress = await serveStatus(newBody);
  const moved: Peer[] = [{ id: ID_A, name: "alpha", address: changedAddress }];
  const afterChange = await checkPeers(moved, first.seen);
  assert.equal(afterChange.observations[0]?.id, ID_A);
  assert.equal(afterChange.observations[0]?.name, "renamed");
  assert.equal(afterChange.observations[0]?.changed, true);
  assert.equal(afterChange.observations[0]?.previous, "sha256:one");
  assert.equal(afterChange.observations[0]?.fingerprint, "sha256:two");

  const offline: Peer[] = [{ id: ID_A, name: "alpha", address: "http://127.0.0.1:1" }];
  const down = await checkPeers(offline, afterChange.seen, { timeoutMs: 500 });
  assert.equal(down.observations[0]?.reachable, false);
  assert.equal(down.observations[0]?.changed, null);
  assert.equal(typeof down.observations[0]?.error, "string");
  assert.deepEqual(down.seen, { [ID_A]: "sha256:two" });
});

test("sendPeerMessage posts through the interjection channel and maps the response", async () => {
  const seen: { body?: Record<string, unknown>; path?: string } = {};
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      seen.path = req.url ?? "";
      seen.body = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ delivered: "steer", session: "s1", turnId: "t1", seq: 4 }));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;

  const sent = await sendPeerMessage(base, { text: "hello", from: SELF });
  assert.deepEqual(sent, { ok: true, delivered: "steer", session: "s1", turnId: "t1", seq: 4 });
  assert.equal(seen.path, "/api/federation/message");
  assert.deepEqual(seen.body, { text: "hello", from: SELF });

  const refused = createServer((_req, res) => {
    res.writeHead(400, { "content-type": "text/plain" });
    res.end("sender_unverified");
  });
  servers.push(refused);
  await new Promise<void>((done) => refused.listen(0, "127.0.0.1", () => done()));
  const refusedAddress = refused.address();
  if (typeof refusedAddress !== "object" || refusedAddress === null) throw new Error("no address");
  const bad = await sendPeerMessage(`http://127.0.0.1:${refusedAddress.port}`, { text: "hi", from: SELF });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.ok(bad.error.includes("HTTP 400"));
  if (!bad.ok) assert.ok(bad.error.includes("sender_unverified"));

  const garbageAddress = await serveStatus("not json");
  const garbage = await sendPeerMessage(garbageAddress, { text: "hi", from: SELF });
  assert.equal(garbage.ok, false);

  const offline = await sendPeerMessage("http://127.0.0.1:1", { text: "hi", from: SELF }, { timeoutMs: 500 });
  assert.equal(offline.ok, false);
});

test("askPeer reads text and done events, including a record split across chunks", async () => {
  const address = await serveChat((res) => {
    res.write('data: {"type":"text","text":"hel');
    setTimeout(() => {
      res.write('lo"}\n\n');
      res.write('data: {"type":"done","status":"completed","text":"hello"}\n\n');
      res.end();
    }, 5);
  });
  const answer = await askPeer(address, { text: "hi" });
  assert.deepEqual(answer, { ok: true, status: "completed", text: "hello", events: 2 });
});

test("askPeer falls back to the streamed text when done carries none", async () => {
  const address = await serveChat((res) => {
    res.write('data: {"type":"text","text":"partial "}\n\n');
    res.write('data: {"type":"text","text":"answer"}\n\n');
    res.write('data: {"type":"done","status":"completed"}\n\n');
    res.end();
  });
  const answer = await askPeer(address, { text: "hi" });
  assert.deepEqual(answer, { ok: true, status: "completed", text: "partial answer", events: 3 });
});

test("askPeer surfaces a peer error event and a non-200 response", async () => {
  const failing = await serveChat((res) => {
    res.write('data: {"type":"error","error":"boom"}\n\n');
    res.end();
  });
  assert.deepEqual(await askPeer(failing, { text: "hi" }), { ok: false, error: "boom" });

  const busy = await serveChat((res) => {
    res.end(JSON.stringify({ error: "session_busy" }));
  }, 409);
  const refused = await askPeer(busy, { text: "hi" });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.ok(refused.error.includes("HTTP 409"));
});

test("resolvePeer resolves a full id, an id prefix of at least 8 chars, or a unique name", () => {
  const peers = [
    { id: ID_A, name: "alpha", address: "http://127.0.0.1:4101", source: "discovered" as const },
    { id: ID_B, name: "beta", address: "http://127.0.0.1:4102", source: "discovered" as const },
    { name: "manual", address: "http://127.0.0.1:4103", source: "table" as const }
  ];
  const byId = resolvePeer(peers, ID_A);
  assert.equal(byId.ok, true);
  if (byId.ok) assert.equal(byId.peer.name, "alpha");

  const byPrefix = resolvePeer(peers, "bbbbbbbb");
  assert.equal(byPrefix.ok, true);
  if (byPrefix.ok) assert.equal(byPrefix.peer.id, ID_B);

  const byName = resolvePeer(peers, "manual");
  assert.equal(byName.ok, true);
  if (byName.ok) assert.equal(byName.peer.address, "http://127.0.0.1:4103");

  // A short prefix is not a prefix selector, only a name.
  const short = resolvePeer(peers, "bbbb");
  assert.equal(short.ok, false);

  const missing = resolvePeer(peers, "gamma");
  assert.equal(missing.ok, false);

  const ambiguous = resolvePeer(
    [
      { id: ID_A, name: "lab", address: "http://127.0.0.1:4101", source: "discovered" },
      { id: ID_B, name: "lab", address: "http://127.0.0.1:4102", source: "discovered" }
    ],
    "lab"
  );
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) {
    assert.ok(ambiguous.error.includes(ID_A));
    assert.ok(ambiguous.error.includes(ID_B));
  }
});

test("selfIdentity reads this cell's id, name and listening port", () => {
  const root = tempDir("softlet-federation-");
  assert.equal(selfIdentity(root), undefined);

  writeFileSync(join(root, "agent.json"), JSON.stringify({ name: "self", id: ID_A }));
  assert.equal(selfIdentity(root), undefined);

  mkdirSync(join(root, ".softlet"), { recursive: true });
  writeFileSync(join(root, ".softlet", "run.json"), JSON.stringify({ state: "listening", port: 4301 }));
  assert.deepEqual(selfIdentity(root), { id: ID_A, name: "self", address: "http://127.0.0.1:4301" });

  writeFileSync(join(root, "config.json"), JSON.stringify({ port: 4302 }));
  writeFileSync(join(root, ".softlet", "run.json"), JSON.stringify({ state: "starting" }));
  assert.deepEqual(selfIdentity(root), { id: ID_A, name: "self", address: "http://127.0.0.1:4302" });
});

test("last seen round-trips and reports a corrupt file", () => {
  const root = tempDir("softlet-federation-");
  const file = lastSeenPath(root);
  assert.deepEqual(readLastSeen(file), { seen: {} });

  writeLastSeen(file, { [ID_A]: "sha256:one" });
  assert.deepEqual(readLastSeen(file), { seen: { [ID_A]: "sha256:one" } });

  writeLastSeen(file, { [ID_A]: 7 as unknown as string });
  const malformed = readLastSeen(file);
  assert.equal(typeof malformed.error, "string");

  writeFileSync(file, "[1,2]");
  const corrupt = readLastSeen(file);
  assert.equal(typeof corrupt.error, "string");
  assert.deepEqual(corrupt.seen, {});
});

test("parseOrigin parses a federation origin and rejects malformed ones", () => {
  const origin = { kind: "federation" as const, id: ID_A, name: "base0", address: "http://127.0.0.1:35367" };
  assert.deepEqual(parseOrigin(origin), origin);
  assert.deepEqual(parseOrigin({ ...origin, name: "" }), { ...origin, name: origin.id });
  assert.equal(parseOrigin({ ...origin, kind: "other" }), undefined);
  assert.equal(parseOrigin({ ...origin, id: "" }), undefined);
  assert.equal(parseOrigin({ ...origin, address: "" }), undefined);
  assert.equal(parseOrigin(null), undefined);
  assert.equal(parseOrigin("x"), undefined);
});

test("federationEnvelope renders one federation block with escaped attributes and a raw body", () => {
  const origin = { kind: "federation" as const, id: ID_A, name: 'a"b&c', address: "http://127.0.0.1:35367" };
  assert.equal(
    federationEnvelope(origin, "正文\n第二行"),
    `<softlet:federation from-id="${ID_A}" from-name="a&quot;b&amp;c" address="http://127.0.0.1:35367">\n正文\n第二行\n</softlet:federation>`
  );
});
