/**
 * Reads runtime environment variables across Cloudflare Workers (`cloudflare:workers`),
 * Vite/Astro (`import.meta.env`), and Node.js (`process.env`).
 */
export async function getServerEnv(name: string): Promise<string | undefined> {
  try {
    const cfWorkers = await import("cloudflare:workers");
    const cfEnv = cfWorkers.env as unknown as Record<string, unknown> | undefined;
    const cfVal = cfEnv?.[name];
    if (typeof cfVal === "string" && cfVal.length > 0) {
      return cfVal;
    }
  } catch {
    // Not running inside Cloudflare Workers runtime
  }

  const viteVal = (import.meta.env as Record<string, string | undefined>)[name];
  if (viteVal) {
    return viteVal;
  }

  if (typeof process !== "undefined" && process.env) {
    return process.env[name];
  }

  return undefined;
}
