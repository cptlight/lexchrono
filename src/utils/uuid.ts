/**
 * Cross-platform ID generator.
 *
 * `crypto.randomUUID()` only exists in secure contexts and is missing from
 * older WKWebView builds. Tauri custom-protocol origins are usually treated as
 * secure, but a `https://tauri.localhost`-less dev webview can fall back to
 * non-secure-context rules, so guard every layer of the fallback chain.
 */

function bytesToUuid(bytes: Uint8Array): string {
  // RFC 4122 version 4 + variant bits.
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < bytes.length; i++) hex.push(bytes[i].toString(16).padStart(2, "0"));
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

export function newId(): string {
  const c: Crypto | undefined = typeof crypto !== "undefined" ? crypto : undefined;

  if (c && typeof c.randomUUID === "function") {
    try {
      return c.randomUUID();
    } catch {
      // Non-secure context on some engines throws instead of being undefined.
    }
  }

  if (c && typeof c.getRandomValues === "function") {
    try {
      const bytes = new Uint8Array(16);
      c.getRandomValues(bytes);
      return bytesToUuid(bytes);
    } catch {
      // Fall through to the Math.random path.
    }
  }

  const bytes = new Uint8Array(16);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytesToUuid(bytes);
}
