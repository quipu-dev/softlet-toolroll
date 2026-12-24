/**
 * Opt-in live check against two running cells.
 *
 * Give it the loopback addresses of two cells that are already serving:
 *
 *   FEDERATION_PROBE_A=http://127.0.0.1:4300 \
 *   FEDERATION_PROBE_B=http://127.0.0.1:4301 \
 *   node live-probe.ts [--send] [--ask]
 *
 * Default stage is read-only: read both statuses, run one fingerprint check,
 * then check again and assert the fingerprint is unchanged. `--send` posts one
 * probe message to B through its interjection channel (leaves a record on B).
 * `--ask` delegates one chat turn to B and waits for its final text; that
 * needs B to have a usable model and key and may incur model cost.
 *
 * It is not part of the deterministic test suite. Without two running cells it
 * exits before making any request.
 */
import {
  askPeer,
  checkPeers,
  fetchPeerStatus,
  sendPeerMessage,
  type SelfIdentity
} from "../reference/federation.ts";

const [addressA, addressB] = [process.env.FEDERATION_PROBE_A?.trim() ?? "", process.env.FEDERATION_PROBE_B?.trim() ?? ""];
const flags = new Set(process.argv.slice(2));
for (const flag of flags) {
  if (flag !== "--send" && flag !== "--ask") {
    console.error(`unknown flag: ${flag}`);
    console.error("usage: FEDERATION_PROBE_A=<url> FEDERATION_PROBE_B=<url> node live-probe.ts [--send] [--ask]");
    process.exit(2);
  }
}
if (addressA === "" || addressB === "") {
  console.error("FEDERATION_PROBE_A and FEDERATION_PROBE_B are required; no request was made.");
  process.exit(1);
}

function fail(message: string): never {
  console.error(`federation live probe: ${message}`);
  process.exit(1);
}

try {
  const a = await fetchPeerStatus(addressA, { timeoutMs: 5000 });
  if (!a.ok) fail(`A status failed: ${a.error}`);
  const b = await fetchPeerStatus(addressB, { timeoutMs: 5000 });
  if (!b.ok) fail(`B status failed: ${b.error}`);
  const selfA = a.status;
  const selfB = b.status;
  if (selfA.id === selfB.id) fail(`A and B report the same id ${selfA.id}`);
  console.log(`A ${selfA.cell} (${selfA.id}) rev ${selfA.revision} ${selfA.fingerprint}`);
  console.log(`B ${selfB.cell} (${selfB.id}) rev ${selfB.revision} ${selfB.fingerprint}`);

  const peerOfA = [{ id: selfB.id, name: selfB.cell, address: addressB }];
  const first = await checkPeers(peerOfA, {}, { timeoutMs: 5000 });
  const firstLook = first.observations[0];
  if (firstLook === undefined || !firstLook.reachable) fail(`first check failed: ${firstLook?.error ?? "no observation"}`);
  if (firstLook.changed !== null || !firstLook.firstSeen) fail("first look was not reported as firstSeen with changed=null");
  const again = await checkPeers(peerOfA, first.seen, { timeoutMs: 5000 });
  const secondLook = again.observations[0];
  if (secondLook === undefined || !secondLook.reachable) fail(`second check failed: ${secondLook?.error ?? "no observation"}`);
  if (secondLook.changed !== false) fail("unchanged source was reported as changed");
  console.log(`check: firstSeen=true, second changed=false, fingerprint ${firstLook.fingerprint ?? "?"}`);

  const self: SelfIdentity = { id: selfA.id, name: selfA.cell, address: addressA };

  if (flags.has("--send")) {
    const sent = await sendPeerMessage(addressB, { text: "federation live probe: ping from A", from: self });
    if (!sent.ok) fail(`send failed: ${sent.error}`);
    console.log(`send: delivered=${sent.delivered}${sent.session === undefined ? "" : ` session=${sent.session}`}`);
  }

  if (flags.has("--ask")) {
    const answer = await askPeer(addressB, { text: "Reply with one word: pong", from: self }, { timeoutMs: 120_000 });
    if (!answer.ok) fail(`ask failed: ${answer.error}`);
    console.log(`ask: status=${answer.status} events=${answer.events} text=${JSON.stringify(answer.text.slice(0, 80))}`);
  }
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
