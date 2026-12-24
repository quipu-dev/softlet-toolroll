/**
 * Opt-in live check for the computer-use reference with a real cua-driver and
 * a real desktop session.
 *
 * It is read-only with respect to the desktop: it lists the driver's tools,
 * asks for one schema, and captures the desktop once with a small image cap.
 * It does not click, type, focus, launch or close anything. It does not send
 * the screenshot anywhere; the injected sink only measures the bytes.
 *
 * Run it only where cua-driver is installed and a graphical session is
 * available; it is not part of the deterministic test suite.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createComputer, type AttachmentSink, type JsonObject } from "../reference/computer.ts";

const scratchParent = join(process.cwd(), ".tmp");
mkdirSync(scratchParent, { recursive: true });
const root = mkdtempSync(join(scratchParent, "computer-use-probe-"));

let capturedBytes = 0;
const sink: AttachmentSink = {
  async admit(input) {
    capturedBytes = input.data.length;
    return { id: `probe:${capturedBytes}`, name: input.name, bytes: input.data.length };
  }
};

const computer = createComputer({ root, attachments: sink });

try {
  const listed = (await computer.run({ tool: "list" })) as { tools?: Array<{ name: string }> };
  const names = (listed.tools ?? []).map((entry) => entry.name);
  if (names.length === 0) throw new Error("list returned no tools");
  if (!names.includes("get_desktop_state")) throw new Error("list is missing get_desktop_state");
  console.log(`list: ${names.length} tool(s)`);

  const described = await computer.run({ tool: "describe", args: { name: "get_desktop_state" } });
  if (typeof described !== "string" || !described.includes("screenshot_out_file")) {
    throw new Error("describe did not return the expected schema text");
  }
  console.log(`describe: get_desktop_state schema, ${described.length} chars`);

  const captured = (await computer.run({
    tool: "get_desktop_state",
    args: { max_image_dimension: 256 }
  })) as unknown as {
    kind?: string;
    attachment?: { bytes?: number; name?: string };
    result?: JsonObject;
  };
  if (captured.kind !== "image") throw new Error(`expected an image result, got ${String(captured.kind)}`);
  if (!captured.attachment || captured.attachment.bytes !== capturedBytes || capturedBytes === 0) {
    throw new Error("screenshot was not admitted to the sink");
  }
  const result = captured.result ?? {};
  if ("screenshot_png_b64" in result) throw new Error("screenshot bytes leaked into the text result");
  console.log(
    `capture: ${capturedBytes} bytes admitted as ${String(captured.attachment.name)}; ` +
      `screen ${String(result.screen_width)}x${String(result.screen_height)}, ` +
      `image ${String(result.screenshot_width)}x${String(result.screenshot_height)}, ` +
      `${Array.isArray(result.windows) ? result.windows.length : 0} window(s)`
  );

  const scratch = join(root, ".softlet", "computer");
  const leftovers = existsSync(scratch) ? readdirSync(scratch) : [];
  if (leftovers.length !== 0) throw new Error(`scratch screenshots were not cleaned: ${leftovers.join(", ")}`);
  console.log("scratch: empty after call");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
