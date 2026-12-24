/**
 * Where an inbound message came from: a fact stamped by the receiving host
 * after it checked the sender's `/api/federation/status` id. The model reads
 * it as `<softlet:federation from-id="…" from-name="…" address="…">`.
 */
export type MessageOrigin = { kind: "federation"; id: string; name: string; address: string };

export function parseOrigin(value: unknown): MessageOrigin | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind !== "federation") return undefined;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  const address = typeof record.address === "string" ? record.address.trim() : "";
  if (id === "" || address === "") return undefined;
  return { kind: "federation", id, name: name === "" ? id : name, address };
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One federated message as the model reads it. */
export function federationEnvelope(origin: MessageOrigin, text: string): string {
  const open = `<softlet:federation from-id="${attribute(origin.id)}" from-name="${attribute(origin.name)}" address="${attribute(origin.address)}">`;
  return `${open}\n${text}\n</softlet:federation>`;
}
