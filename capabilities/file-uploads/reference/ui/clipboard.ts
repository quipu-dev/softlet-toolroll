/**
 * Put text on the host clipboard.
 *
 * The async Clipboard API needs a secure context and permission, so a denied
 * write is a normal outcome, not an exception: the caller decides what to say.
 * `execCommand` is the last resort for hosts that omit the async API (jsdom,
 * plain http on a non-localhost origin).
 */
export async function writeClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Denied permission or an iframe policy: do not claim success.
      return false;
    }
  }
  if (typeof document.execCommand !== "function") return false;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.left = "-9999px";
  document.body.appendChild(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}
