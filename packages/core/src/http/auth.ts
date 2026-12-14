export interface SessionClaims {
  sub: string;
  role: "admin" | "user";
  exp: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

/**
 * Issues a signed HMAC-SHA256 session token compatible with both Node.js and Cloudflare Workers.
 */
export async function createSessionToken(
  claims: SessionClaims,
  secret: string
): Promise<string> {
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const key = await importHmacKey(secret);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return `${payload}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Verifies a Bearer token signature and expiration. Never trusts unauthenticated userIds from request bodies.
 */
export async function verifySessionToken(
  token: string,
  secret: string,
  nowEpochSec = Math.floor(Date.now() / 1000)
): Promise<SessionClaims | null> {
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadPart, sigPart] = parts as [string, string];
  if (!payloadPart || !sigPart) return null;

  try {
    const key = await importHmacKey(secret);
    const sigBytes = fromBase64Url(sigPart);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes.buffer as ArrayBuffer,
      encoder.encode(payloadPart)
    );
    if (!valid) return null;

    const claims = JSON.parse(decoder.decode(fromBase64Url(payloadPart))) as SessionClaims;
    if (
      typeof claims.sub !== "string" ||
      !claims.sub ||
      (claims.role !== "admin" && claims.role !== "user") ||
      typeof claims.exp !== "number" ||
      claims.exp <= nowEpochSec
    ) {
      return null;
    }

    return claims;
  } catch {
    return null;
  }
}
