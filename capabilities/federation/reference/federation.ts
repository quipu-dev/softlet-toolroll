/**
 * Reference implementation of same-machine cell federation (facts and
 * boundaries only): announcement discovery, an optional explicit peer table,
 * a read-only status endpoint client, fingerprint diffing, and the two
 * peer-to-peer calls (an interjection-channel send and a delegated chat turn).
 *
 * Self-contained: Node standard library only, no cell packages, no third party
 * dependency. Two sources make the neighbours of a cell:
 *
 * - announcements: each running cell writes one JSON record into the machine's
 *   shared state directory (`~/.local/state/softlet/cells/` by default); the
 *   directory is a run-trace board, never a roster — a reader scans it, filters
 *   dead pids and validates identity when it asks;
 * - `federation.json` in the cell root: optional explicit entries that override
 *   an announced address or name a cell that is not announcing.
 *
 * Identity is the cell's immutable `id` (lowercase UUID v4); `name` is a
 * mutable label and may repeat. A duplicate id is an explicit conflict; a
 * duplicate name is not. The cell's own facts are read-only: a fingerprint over
 * the copy set (sources + catalog), its build revision and its git state.
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export const FEDERATION_FILE = "federation.json";
export const FEDERATION_STATUS_PATH = "/api/federation/status";

/** Lowercase UUID v4: the opaque identity of one cell. */
const CELL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isCellId(value: unknown): value is string {
  return typeof value === "string" && CELL_ID.test(value);
}

type JsonObjectRead =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; missing: boolean; error: string };

/** Read one JSON object. A missing file is a first-class answer; arrays and scalars are not objects. */
function readJsonObject(file: string): JsonObjectRead {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, missing: true, error: "missing" };
    return { ok: false, missing: false, error: error instanceof Error ? error.message : String(error) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, missing: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, missing: false, error: "expected a JSON object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/** Write beside the target, then rename: readers see the old file or the new one. */
function writeJsonAtomic(file: string, value: unknown, mode = 0o600): void {
  const temporary = join(dirname(file), `.${basename(file)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist; the original error is the useful one.
    }
    throw error;
  }
}

export type FederationGitState = { head: string | null; dirty: boolean | null };

export type FederationStatus = {
  /** Individual identity (lowercase UUID v4). */
  id: string;
  /** Mutable label; may differ from what a neighbour wrote down. */
  cell: string;
  revision: number;
  git: FederationGitState;
  fingerprint: string;
};

export type Peer = { id?: string; name: string; address: string };

export type PeerTable = {
  peers: Peer[];
  missing: boolean;
  errors: string[];
};

export function federationPath(cellRoot: string): string {
  return join(cellRoot, FEDERATION_FILE);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** One peer address: http on loopback, no credentials, no path. */
export function parsePeerAddress(raw: unknown): { ok: true; address: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: "地址必须是非空字符串" };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: `不是合法 URL：${String(raw)}` };
  }
  if (url.protocol !== "http:") return { ok: false, error: `只允许 http 地址：${raw}` };
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return { ok: false, error: `只允许回环地址：${raw}` };
  if (url.username !== "" || url.password !== "") return { ok: false, error: `地址不带凭据：${raw}` };
  if (url.pathname !== "/" && url.pathname !== "") return { ok: false, error: `地址不能带路径：${raw}` };
  if (url.search !== "" || url.hash !== "") return { ok: false, error: `地址不能带查询或片段：${raw}` };
  return { ok: true, address: url.origin };
}

/** Read the optional explicit table. Invalid entries are errors, never silently dropped. */
export function readPeerTable(file: string): PeerTable {
  const read = readJsonObject(file);
  if (!read.ok) {
    if (read.missing) return { peers: [], missing: true, errors: [] };
    return { peers: [], missing: false, errors: [`${basename(file)}: ${read.error}`] };
  }
  const raw = read.value.peers;
  if (!Array.isArray(raw)) return { peers: [], missing: false, errors: [`${basename(file)}: peers 必须是数组`] };
  const errors: string[] = [];
  const peers: Peer[] = [];
  const ids = new Set<string>();
  raw.forEach((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`peers[${index}]: 必须是对象`);
      return;
    }
    const record = entry as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (name === "") {
      errors.push(`peers[${index}]: 缺少 name`);
      return;
    }
    const address = parsePeerAddress(record.address);
    if (!address.ok) {
      errors.push(`peers[${index}] (${name}): ${address.error}`);
      return;
    }
    let id: string | undefined;
    if (record.id !== undefined) {
      if (!isCellId(record.id)) {
        errors.push(`peers[${index}] (${name}): id 不是小写 UUID v4：${String(record.id)}`);
        return;
      }
      if (ids.has(record.id)) {
        errors.push(`peers[${index}] (${name}): id 重复`);
        return;
      }
      id = record.id;
      ids.add(id);
    }
    peers.push({ ...(id === undefined ? {} : { id }), name, address: address.address });
  });
  return { peers, missing: false, errors };
}

export function writePeerTable(file: string, peers: readonly Peer[]): void {
  writeJsonAtomic(file, {
    peers: peers.map((peer) => ({ ...(peer.id === undefined ? {} : { id: peer.id }), name: peer.name, address: peer.address }))
  });
}

function listFiles(root: string, base: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      listFiles(path, base, out);
      continue;
    }
    if (stats.isFile()) out.push(relative(base, path).split(sep).join("/"));
  }
}

const FINGERPRINT_ROOTS = ["packages", "catalog"] as const;

/** Digest of the copy-set sources: `packages/` and `catalog/`, by path and bytes. */
export function sourceFingerprint(cellRoot: string): string {
  const files: string[] = [];
  for (const dir of FINGERPRINT_ROOTS) listFiles(join(cellRoot, dir), cellRoot, files);
  files.sort();
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file, "utf8");
    hash.update("\0");
    hash.update(readFileSync(join(cellRoot, file)));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function runGit(cellRoot: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((done) => {
    execFile("git", ["-C", cellRoot, ...args], { timeout: 3000, encoding: "utf8" }, (error, stdout) => {
      done(error === null ? stdout : undefined);
    });
  });
}

/** Git head and dirty state; both null when this tree is not a repository. */
export async function gitState(cellRoot: string): Promise<FederationGitState> {
  const head = await runGit(cellRoot, ["rev-parse", "HEAD"]);
  if (head === undefined || head.trim() === "") return { head: null, dirty: null };
  const status = await runGit(cellRoot, ["status", "--porcelain"]);
  return { head: head.trim(), dirty: status === undefined ? null : status.trim() !== "" };
}

export async function buildStatus(
  cellRoot: string,
  identity: { id: string; cell: string; revision: number }
): Promise<FederationStatus> {
  const git = await gitState(cellRoot);
  return {
    id: identity.id,
    cell: identity.cell,
    revision: identity.revision,
    git,
    fingerprint: sourceFingerprint(cellRoot)
  };
}

function parseStatus(value: unknown): FederationStatus | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    typeof record.cell !== "string" ||
    typeof record.revision !== "number" ||
    typeof record.fingerprint !== "string"
  ) {
    return undefined;
  }
  const git = record.git;
  if (git === null || typeof git !== "object" || Array.isArray(git)) return undefined;
  const g = git as Record<string, unknown>;
  const head = g.head === null || typeof g.head === "string" ? g.head : undefined;
  const dirty = g.dirty === null || typeof g.dirty === "boolean" ? g.dirty : undefined;
  if (head === undefined || dirty === undefined) return undefined;
  return {
    id: record.id,
    cell: record.cell,
    revision: record.revision,
    git: { head, dirty },
    fingerprint: record.fingerprint
  };
}

export type PeerStatusResult = { ok: true; status: FederationStatus } | { ok: false; error: string };

/** Fetch wraps network failures; keep the cause so "connection refused" is visible. */
function fetchErrorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message !== "") return `${error.message}: ${cause.message}`;
  return error.message;
}

/**
 * Ask one peer for its status; every failure is a result, never a silent skip.
 * With `expectedId` the peer is checked by identity; the name may have changed.
 * Without an id (legacy name-only entry) the name is the check.
 */
export async function fetchPeerStatus(
  address: string,
  options: { timeoutMs?: number; expectedId?: string; expectedName?: string } = {}
): Promise<PeerStatusResult> {
  const timeoutMs = options.timeoutMs ?? 2000;
  let response: Response;
  try {
    response = await fetch(`${address}${FEDERATION_STATUS_PATH}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" }
    });
  } catch (error) {
    return { ok: false, error: fetchErrorText(error) };
  }
  if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: "响应不是 JSON" };
  }
  const status = parseStatus(body);
  if (status === undefined) return { ok: false, error: "响应不是联邦状态" };
  if (options.expectedId !== undefined && status.id !== options.expectedId) {
    return { ok: false, error: `id 不匹配：期望 ${options.expectedId}，实际 ${status.id}` };
  }
  if (options.expectedId === undefined && options.expectedName !== undefined && status.cell !== options.expectedName) {
    return { ok: false, error: `名称不匹配：期望 ${options.expectedName}，实际 ${status.cell}` };
  }
  return { ok: true, status };
}

// ---------------------------------------------------------------------------
// Announcements: the machine-local run-trace board.

/** Machine state directory: `SOFTLET_STATE_HOME`, else `$XDG_STATE_HOME/softlet`, else `~/.local/state/softlet`. */
export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SOFTLET_STATE_HOME;
  if (override !== undefined && override !== "") return override;
  const base = env.XDG_STATE_HOME;
  return join(base !== undefined && base !== "" ? base : join(homedir(), ".local", "state"), "softlet");
}

/** The directory where running cells announce themselves. */
export function cellsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateHome(env), "cells");
}

export type Announcement = {
  id: string;
  name: string;
  address: string;
  pid: number;
  root: string;
  startedAt: string;
};

export function announcementPath(dir: string, id: string, pid: number): string {
  return join(dir, `${id}-${pid}.json`);
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseAnnouncement(value: Record<string, unknown>): Announcement | undefined {
  if (typeof value.id !== "string" || !isCellId(value.id)) return undefined;
  if (typeof value.name !== "string" || value.name.trim() === "") return undefined;
  const address = parsePeerAddress(value.address);
  if (!address.ok) return undefined;
  if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0) return undefined;
  if (typeof value.root !== "string" || value.root === "") return undefined;
  if (typeof value.startedAt !== "string") return undefined;
  return {
    id: value.id,
    name: value.name,
    address: address.address,
    pid: value.pid,
    root: value.root,
    startedAt: value.startedAt
  };
}

export type AnnounceResult = { file: string; conflicts: string[] };

/**
 * Write this process's announcement. A same-id record with a live pid is a
 * conflict and is reported (never overwritten); a same-id record with a dead
 * pid is this cell's own ghost and is removed.
 */
export function announceCell(dir: string, record: Announcement): AnnounceResult {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const conflicts: string[] = [];
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    const read = readJsonObject(join(dir, entry));
    if (!read.ok) continue;
    const otherId = read.value.id;
    const otherPid = read.value.pid;
    if (otherId === record.id && typeof otherPid === "number" && otherPid !== record.pid) {
      if (processAlive(otherPid)) conflicts.push(`id ${record.id} 已在 pid ${otherPid} 运行（重复的 id）`);
      else rmSync(join(dir, entry), { force: true });
    }
  }
  const file = announcementPath(dir, record.id, record.pid);
  writeJsonAtomic(file, record);
  return { file, conflicts };
}

export function removeAnnouncement(dir: string, id: string, pid: number): void {
  try {
    rmSync(announcementPath(dir, id, pid), { force: true });
  } catch {
    // Already gone; nothing to report.
  }
}

export type AnnouncementScan = {
  records: Announcement[];
  errors: string[];
  conflicts: string[];
};

/**
 * Read live announcements. Dead pids and corrupt files never become peers;
 * corrupt files are reported. Two live records with one id (or one address
 * under different ids) are a conflict, and neither is used.
 */
export function scanAnnouncements(
  dir: string,
  options: { alive?: (pid: number) => boolean } = {}
): AnnouncementScan {
  const alive = options.alive ?? processAlive;
  const errors: string[] = [];
  const conflicts: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { records: [], errors, conflicts };
    return { records: [], errors: [`无法读取公告目录 ${dir}：${error instanceof Error ? error.message : String(error)}`], conflicts };
  }
  const records: Announcement[] = [];
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".json")) continue;
    const read = readJsonObject(join(dir, entry));
    if (!read.ok) {
      errors.push(`${entry}: ${read.error}`);
      continue;
    }
    const record = parseAnnouncement(read.value);
    if (record === undefined) {
      errors.push(`${entry}: 不是合法的公告记录`);
      continue;
    }
    if (!alive(record.pid)) continue;
    records.push(record);
  }
  const byId = new Map<string, Announcement[]>();
  for (const record of records) {
    const list = byId.get(record.id) ?? [];
    list.push(record);
    byId.set(record.id, list);
  }
  const live: Announcement[] = [];
  for (const [id, list] of byId) {
    if (list.length > 1) {
      conflicts.push(`id ${id} 同时被 ${list.length} 个运行中的细胞公告（${list.map((item) => item.name).join("、")}）`);
      continue;
    }
    const record = list[0];
    if (record !== undefined) live.push(record);
  }
  const byAddress = new Map<string, Announcement[]>();
  for (const record of live) {
    const list = byAddress.get(record.address) ?? [];
    list.push(record);
    byAddress.set(record.address, list);
  }
  const unique: Announcement[] = [];
  for (const [address, list] of byAddress) {
    if (list.length > 1) {
      conflicts.push(`地址 ${address} 同时被 ${list.map((item) => item.id).join("、")} 公告`);
      continue;
    }
    const record = list[0];
    if (record !== undefined) unique.push(record);
  }
  unique.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { records: unique, errors, conflicts };
}

// ---------------------------------------------------------------------------
// Effective neighbours: announcements ∪ explicit table.

export type PeerSource = "table" | "discovered" | "both";

export type EffectivePeer = Peer & { source: PeerSource };

export type EffectivePeers = {
  peers: EffectivePeer[];
  conflicts: string[];
  errors: string[];
  announcements: Announcement[];
};

/**
 * Merge announcements with the explicit table. The explicit table wins an
 * address for a known peer; entries with only a name match an announced peer
 * when exactly one carries that name (two is an ambiguity, not a guess).
 */
function ownCellId(cellRoot: string): string | undefined {
  const read = readJsonObject(join(cellRoot, "agent.json"));
  if (!read.ok) return undefined;
  const id = read.value.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

export function effectivePeers(
  cellRoot: string,
  options: { tableFile?: string; cellsDirectory?: string; alive?: (pid: number) => boolean } = {}
): EffectivePeers {
  const table = readPeerTable(options.tableFile ?? federationPath(cellRoot));
  const scan = scanAnnouncements(options.cellsDirectory ?? cellsDir(), {
    ...(options.alive === undefined ? {} : { alive: options.alive })
  });
  const selfId = ownCellId(cellRoot);
  const records = selfId === undefined ? scan.records : scan.records.filter((record) => record.id !== selfId);
  const conflicts = [...scan.conflicts];
  const errors = [...table.errors, ...scan.errors];
  const used = new Set<string>();
  const peers: EffectivePeer[] = [];

  for (const explicit of table.peers) {
    let match: Announcement | undefined;
    if (explicit.id !== undefined) {
      if (explicit.id === selfId) continue;
      match = records.find((record) => record.id === explicit.id);
    } else {
      const byName = records.filter((record) => record.name === explicit.name);
      if (byName.length > 1) {
        conflicts.push(`显式表条目 ${explicit.name} 没有 id，公告里有 ${byName.length} 个同名细胞；请写 id`);
        continue;
      }
      match = byName[0];
    }
    if (match !== undefined) used.add(match.id);
    peers.push({
      ...(match === undefined && explicit.id === undefined ? {} : { id: match?.id ?? explicit.id }),
      name: explicit.name,
      address: explicit.address,
      source: match === undefined ? "table" : "both"
    });
  }
  for (const record of records) {
    if (used.has(record.id)) continue;
    peers.push({ id: record.id, name: record.name, address: record.address, source: "discovered" });
  }

  const ids = new Map<string, EffectivePeer>();
  const addresses = new Map<string, EffectivePeer>();
  const kept: EffectivePeer[] = [];
  for (const peer of peers) {
    if (peer.id !== undefined) {
      const seen = ids.get(peer.id);
      if (seen !== undefined) {
        conflicts.push(`id ${peer.id} 同时出现在 ${seen.name} 与 ${peer.name}`);
        continue;
      }
      ids.set(peer.id, peer);
    }
    const clash = addresses.get(peer.address);
    if (clash !== undefined && (clash.id ?? clash.name) !== (peer.id ?? peer.name)) {
      conflicts.push(`地址 ${peer.address} 同时被 ${clash.name} 与 ${peer.name} 使用`);
      continue;
    }
    addresses.set(peer.address, peer);
    kept.push(peer);
  }
  return { peers: kept, announcements: records, conflicts, errors };
}

export function lastSeenPath(cellRoot: string): string {
  return join(cellRoot, ".softlet", "federation", "last-seen.json");
}

export type LastSeen = { seen: Record<string, string>; error?: string };

export function readLastSeen(file: string): LastSeen {
  const read = readJsonObject(file);
  if (!read.ok) {
    if (read.missing) return { seen: {} };
    return { seen: {}, error: `${basename(file)}: ${read.error}` };
  }
  const seen: Record<string, string> = {};
  const errors: string[] = [];
  for (const [name, value] of Object.entries(read.value)) {
    if (typeof value === "string") seen[name] = value;
    else errors.push(`${basename(file)}: ${name} 的指纹不是字符串`);
  }
  return errors.length === 0 ? { seen } : { seen, error: errors.join("；") };
}

export function writeLastSeen(file: string, seen: Readonly<Record<string, string>>): void {
  mkdirSync(dirname(file), { recursive: true });
  writeJsonAtomic(file, seen);
}

export type PeerObservation = {
  id?: string;
  name: string;
  address: string;
  reachable: boolean;
  /** null when unreachable or when this is the first look at the peer. */
  changed: boolean | null;
  firstSeen: boolean;
  previous?: string;
  fingerprint?: string;
  status?: FederationStatus;
  error?: string;
};

/** Last-seen key: identity when known, the label for legacy name-only entries. */
export function peerKey(peer: { id?: string; name: string }): string {
  return peer.id ?? peer.name;
}

/**
 * Ask every peer for its status and compare the fingerprint with what this
 * cell remembered. Equality only: no compatibility claim, no version order.
 * An unreachable peer keeps its remembered fingerprint so a later recovery can
 * still be seen as a change.
 */
export async function checkPeers(
  peers: readonly Peer[],
  seen: Readonly<Record<string, string>>,
  options: { timeoutMs?: number } = {}
): Promise<{ observations: PeerObservation[]; seen: Record<string, string> }> {
  const checked = await Promise.all(
    peers.map(async (peer) => {
      const key = peerKey(peer);
      const previous = seen[key];
      const result = await fetchPeerStatus(peer.address, {
        timeoutMs: options.timeoutMs,
        ...(peer.id === undefined ? { expectedName: peer.name } : { expectedId: peer.id })
      });
      if (!result.ok) {
        return {
          observation: {
            ...(peer.id === undefined ? {} : { id: peer.id }),
            name: peer.name,
            address: peer.address,
            reachable: false,
            changed: null,
            firstSeen: previous === undefined,
            ...(previous === undefined ? {} : { previous }),
            error: result.error
          } satisfies PeerObservation,
          key,
          fingerprint: previous
        };
      }
      const fingerprint = result.status.fingerprint;
      return {
        observation: {
          id: result.status.id,
          name: result.status.cell,
          address: peer.address,
          reachable: true,
          changed: previous === undefined ? null : previous !== fingerprint,
          firstSeen: previous === undefined,
          ...(previous === undefined ? {} : { previous }),
          fingerprint,
          status: result.status
        } satisfies PeerObservation,
        key,
        fingerprint
      };
    })
  );
  const nextSeen: Record<string, string> = {};
  for (const item of checked) {
    if (item.fingerprint !== undefined) nextSeen[item.key] = item.fingerprint;
  }
  return { observations: checked.map((item) => item.observation), seen: nextSeen };
}

export type PeerSendResult =
  | { ok: true; delivered: string; session?: string; turnId?: string; seq?: number }
  | { ok: false; error: string };

/** Deliver one message through the peer's interjection channel; no reply is awaited. */
export async function sendPeerMessage(
  address: string,
  input: { text: string; from: SelfIdentity; session?: string },
  options: { timeoutMs?: number } = {}
): Promise<PeerSendResult> {
  let response: Response;
  try {
    response = await fetch(`${address}/api/federation/message`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000)
    });
  } catch (error) {
    return { ok: false, error: fetchErrorText(error) };
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).trim();
    } catch {
      detail = "";
    }
    return { ok: false, error: `HTTP ${response.status}${detail === "" ? "" : `：${detail}`}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { ok: false, error: "响应不是 JSON" };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "响应不是对象" };
  const record = body as Record<string, unknown>;
  return {
    ok: true,
    delivered: typeof record.delivered === "string" ? record.delivered : "unknown",
    ...(typeof record.session === "string" ? { session: record.session } : {}),
    ...(typeof record.turnId === "string" ? { turnId: record.turnId } : {}),
    ...(typeof record.seq === "number" ? { seq: record.seq } : {})
  };
}

export type PeerAnswer =
  | { ok: true; status: string; text: string; events: number }
  | { ok: false; error: string };

/**
 * Delegate one turn to a peer's `/api/chat` and read its event stream to the
 * end. The turn, its session and its records stay on the peer; this side only
 * returns the final text or the error the peer reported.
 */
export type SelfIdentity = { id: string; name: string; address: string };

/** This cell's own id, name and current address; undefined when it is not running. */
export function selfIdentity(cellRoot: string): SelfIdentity | undefined {
  const agent = readJsonObject(join(cellRoot, "agent.json"));
  if (!agent.ok) return undefined;
  const id = typeof agent.value.id === "string" ? agent.value.id : "";
  const name = typeof agent.value.name === "string" ? agent.value.name : "";
  if (id === "" || name === "") return undefined;
  let port: number | undefined;
  const run = readJsonObject(join(cellRoot, ".softlet", "run.json"));
  if (run.ok && typeof run.value.port === "number" && run.value.state === "listening") port = run.value.port;
  if (port === undefined) {
    const config = readJsonObject(join(cellRoot, "config.json"));
    if (config.ok && typeof config.value.port === "number") port = config.value.port;
  }
  if (port === undefined) return undefined;
  return { id, name, address: `http://127.0.0.1:${port}` };
}

/** Resolve a selector: full id, an id prefix of at least 8 chars, or a unique name. */
export function resolvePeer(
  peers: readonly EffectivePeer[],
  selector: string
): { ok: true; peer: EffectivePeer } | { ok: false; error: string } {
  const direct = peers.filter((peer) => peer.id === selector);
  if (direct.length === 1 && direct[0] !== undefined) return { ok: true, peer: direct[0] };
  if (selector.length >= 8) {
    const byPrefix = peers.filter((peer) => peer.id !== undefined && peer.id.startsWith(selector));
    if (byPrefix.length === 1 && byPrefix[0] !== undefined) return { ok: true, peer: byPrefix[0] };
    if (byPrefix.length > 1) {
      return {
        ok: false,
        error: `id 前缀 ${selector} 匹配多个邻居：${byPrefix.map((peer) => `${peer.id} (${peer.name})`).join("、")}`
      };
    }
  }
  const byName = peers.filter((peer) => peer.name === selector);
  if (byName.length === 1 && byName[0] !== undefined) return { ok: true, peer: byName[0] };
  if (byName.length > 1) {
    return {
      ok: false,
      error: `名字 ${selector} 不唯一：${byName.map((peer) => `${peer.id ?? "?"} (${peer.name})`).join("、")}；请用 id`
    };
  }
  return { ok: false, error: `没有名为 ${selector} 的邻居` };
}

export async function askPeer(
  address: string,
  input: { text: string; session?: string; from?: SelfIdentity },
  options: { timeoutMs?: number } = {}
): Promise<PeerAnswer> {
  const timeoutMs = options.timeoutMs ?? 600_000;
  let response: Response;
  try {
    response = await fetch(`${address}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    return { ok: false, error: fetchErrorText(error) };
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.text()).trim();
    } catch {
      detail = "";
    }
    return { ok: false, error: `HTTP ${response.status}${detail === "" ? "" : `：${detail}`}` };
  }
  if (response.body === null) return { ok: false, error: "响应没有正文" };
  const decoder = new TextDecoder();
  let buffer = "";
  let streamed = "";
  let finalText: string | undefined;
  let status: string | undefined;
  let failure: string | undefined;
  let events = 0;
  const consume = (record: string): void => {
    const data = record
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    if (data.length === 0) return;
    let payload: unknown;
    try {
      payload = JSON.parse(data.join("\n"));
    } catch {
      return;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return;
    const event = payload as Record<string, unknown>;
    events += 1;
    if (event.type === "text" && typeof event.text === "string") streamed += event.text;
    if (event.type === "done") {
      if (typeof event.text === "string") finalText = event.text;
      if (typeof event.status === "string") status = event.status;
    }
    if (event.type === "error" && typeof event.error === "string") failure = event.error;
  };
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf("\n\n");
      while (index !== -1) {
        consume(buffer.slice(0, index));
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf("\n\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim() !== "") consume(buffer);
  } catch (error) {
    return { ok: false, error: `读取对端响应失败：${error instanceof Error ? error.message : String(error)}` };
  } finally {
    reader.releaseLock();
  }
  if (failure !== undefined) return { ok: false, error: failure };
  return { ok: true, status: status ?? "incomplete", text: finalText ?? streamed, events };
}
