import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const ROOT_DIR = process.cwd();
const DIST_DIR = path.join(ROOT_DIR, "dist", "client");
const SITE_ORIGIN = "https://qryptex.in";

const failures = [];
const warnings = [];

function fail(scope, message) {
  failures.push(`[${scope}] ${message}`);
}

function warn(scope, message) {
  warnings.push(`[${scope}] ${message}`);
}

function assert(cond, scope, message) {
  if (!cond) fail(scope, message);
}

function collectHtmlFiles(dir, base = "") {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = path.posix.join(base, entry.name);
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectHtmlFiles(full, rel));
    } else if (entry.isFile() && entry.name === "index.html") {
      const route = base === "" ? "/" : `/${base}`;
      results.push({ route, file: full });
    }
  }
  return results.sort((a, b) => a.route.localeCompare(b.route));
}

function decodeHtml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function getAttr(tag, attrName) {
  const re = new RegExp(`${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = tag.match(re);
  if (!m) return null;
  return decodeHtml(m[1] ?? m[2] ?? m[3] ?? "");
}

function getMeta(html, attr, key) {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (getAttr(tag, attr)?.toLowerCase() === key.toLowerCase()) {
      return getAttr(tag, "content");
    }
  }
  return null;
}

function getLink(html, rel) {
  const tags = html.match(/<link\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const relVal = getAttr(tag, "rel");
    if (relVal && relVal.toLowerCase().split(/\s+/).includes(rel.toLowerCase())) {
      return getAttr(tag, "href");
    }
  }
  return null;
}

function extractHeadings(html) {
  const matches = [...html.matchAll(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  return matches.map((m) => ({
    level: Number(m[1][1]),
    tag: m[1].toUpperCase(),
    text: decodeHtml(m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()),
  }));
}

function extractJsonLd(html, route) {
  const matches = [
    ...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi),
  ];
  const parsed = [];
  for (const m of matches) {
    try {
      parsed.push(JSON.parse(m[1]));
    } catch (err) {
      fail(route, `Invalid JSON-LD: ${err.message}`);
    }
  }
  return parsed;
}

function resolveDistAsset(urlOrPath) {
  const parsed = urlOrPath.startsWith("http")
    ? new URL(urlOrPath)
    : new URL(urlOrPath, SITE_ORIGIN);
  const clean = decodeURIComponent(parsed.pathname);
  if (clean.startsWith("/_vercel/image")) {
    const target = parsed.searchParams.get("url");
    if (!target) return false;
    const targetPath = path.join(DIST_DIR, target.replace(/^\/+/, ""));
    return fs.existsSync(targetPath) && fs.statSync(targetPath).isFile();
  }
  const direct = path.join(DIST_DIR, clean);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return true;
  const idx = path.join(DIST_DIR, clean, "index.html");
  if (fs.existsSync(idx) && fs.statSync(idx).isFile()) return true;
  return false;
}

// 1. Verify build directory exists
assert(fs.existsSync(DIST_DIR), "build", `Missing dist/client at ${DIST_DIR}. Run build first.`);
if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}

// 2. Verify wrangler.jsonc & robots.txt, llms.txt, manifest, icons, OG image
const wranglerPath = path.join(ROOT_DIR, "wrangler.jsonc");
assert(fs.existsSync(wranglerPath), "wrangler.jsonc", "wrangler.jsonc is missing");
if (fs.existsSync(wranglerPath)) {
  try {
    const wcfg = JSON.parse(fs.readFileSync(wranglerPath, "utf8"));
    assert(
      wcfg?.assets?.html_handling === "drop-trailing-slash",
      "wrangler.jsonc",
      'Expected assets.html_handling: "drop-trailing-slash"'
    );
    assert(
      wcfg?.main === "@astrojs/cloudflare/entrypoints/server",
      "wrangler.jsonc",
      'Expected main: "@astrojs/cloudflare/entrypoints/server"'
    );
  } catch (err) {
    fail("wrangler.jsonc", `Invalid JSON in wrangler.jsonc: ${err.message}`);
  }
}

const robotsPath = path.join(DIST_DIR, "robots.txt");
assert(fs.existsSync(robotsPath), "robots.txt", "robots.txt is missing in dist/client");
if (fs.existsSync(robotsPath)) {
  const robots = fs.readFileSync(robotsPath, "utf8");
  assert(robots.startsWith("\n"), "robots.txt", "robots.txt should start with a newline to prevent edge-proxy concatenation");
  assert(robots.endsWith("\n"), "robots.txt", "robots.txt should end with a newline");
  assert(robots.includes("User-agent: *"), "robots.txt", "Missing User-agent: *");
  assert(robots.includes("User-agent: Googlebot"), "robots.txt", "Missing explicit User-agent: Googlebot");
  assert(robots.includes("User-agent: Bingbot"), "robots.txt", "Missing explicit User-agent: Bingbot");
  assert(robots.includes("Allow: /"), "robots.txt", "Missing Allow: /");
  assert(robots.includes("Disallow: /api/"), "robots.txt", "Missing Disallow: /api/");
  assert(
    robots.includes(`Sitemap: ${SITE_ORIGIN}/sitemap-index.xml`),
    "robots.txt",
    "Missing or incorrect Sitemap directive"
  );
  assert(!robots.includes("Disallow: /errors/"), "robots.txt", "Do not block /errors/ in robots.txt so noindex is honored");
}

assert(fs.existsSync(path.join(DIST_DIR, "llms.txt")), "llms.txt", "llms.txt is missing");
assert(fs.existsSync(path.join(DIST_DIR, "og-image.png")), "assets", "og-image.png is missing");
assert(fs.existsSync(path.join(DIST_DIR, "favicon-32x32.png")), "assets", "favicon-32x32.png is missing");
assert(fs.existsSync(path.join(DIST_DIR, "apple-touch-icon.png")), "assets", "apple-touch-icon.png is missing");
assert(fs.existsSync(path.join(DIST_DIR, ".well-known", "security.txt")), "assets", ".well-known/security.txt is missing");

const manifestPath = path.join(DIST_DIR, "site.webmanifest");
assert(fs.existsSync(manifestPath), "manifest", "site.webmanifest is missing");
if (fs.existsSync(manifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    assert(Array.isArray(manifest.icons) && manifest.icons.length >= 2, "manifest", "site.webmanifest must declare icons");
    for (const icon of manifest.icons ?? []) {
      assert(resolveDistAsset(icon.src), "manifest", `Manifest icon missing: ${icon.src}`);
    }
  } catch (err) {
    fail("manifest", `Invalid JSON in site.webmanifest: ${err.message}`);
  }
}

// 3. Verify sitemap-index.xml & sitemap-0.xml
const sitemapIndexPath = path.join(DIST_DIR, "sitemap-index.xml");
const sitemap0Path = path.join(DIST_DIR, "sitemap-0.xml");
assert(fs.existsSync(sitemapIndexPath), "sitemap", "sitemap-index.xml is missing");
assert(fs.existsSync(sitemap0Path), "sitemap", "sitemap-0.xml is missing");
if (fs.existsSync(sitemapIndexPath)) {
  const idxXml = fs.readFileSync(sitemapIndexPath, "utf8");
  assert(idxXml.includes(`${SITE_ORIGIN}/sitemap-0.xml`), "sitemap", "sitemap-index.xml must reference sitemap-0.xml");
}

const sitemapUrls = new Set();
const rawSitemapLocs = [];
if (fs.existsSync(sitemap0Path)) {
  const xml = fs.readFileSync(sitemap0Path, "utf8");
  for (const m of xml.matchAll(/<loc>(.*?)<\/loc>/g)) {
    const loc = m[1].trim();
    rawSitemapLocs.push(loc);
    const normalizedLoc = loc === SITE_ORIGIN ? `${SITE_ORIGIN}/` : loc;
    sitemapUrls.add(normalizedLoc);
    assert(loc.startsWith(SITE_ORIGIN), "sitemap", `Non-production origin in sitemap: ${loc}`);
    assert(!loc.includes("/errors/"), "sitemap", `Error route leaked into sitemap: ${loc}`);
    assert(!loc.includes("/api/"), "sitemap", `API route leaked into sitemap: ${loc}`);
    if (normalizedLoc !== `${SITE_ORIGIN}/`) {
      assert(!loc.endsWith("/"), "sitemap", `Trailing slash in non-root sitemap URL: ${loc}`);
    }
    assert(resolveDistAsset(normalizedLoc), "sitemap", `Sitemap URL does not resolve to built HTML: ${loc}`);
  }
  // Regression check: root URL must appear exactly once and follow trailingSlash: "never"
  const rootLocCount = rawSitemapLocs.filter((u) => u === SITE_ORIGIN || u === `${SITE_ORIGIN}/`).length;
  assert(rootLocCount === 1, "sitemap", `Expected exactly 1 root URL entry in sitemap-0.xml, found ${rootLocCount}`);
  assert(
    rawSitemapLocs.includes(SITE_ORIGIN) && !rawSitemapLocs.includes(`${SITE_ORIGIN}/`),
    "sitemap",
    `Root sitemap URL should be ${SITE_ORIGIN} under trailingSlash: "never" (found: ${rawSitemapLocs.filter((u) => u.startsWith(SITE_ORIGIN)).slice(0, 2).join(", ")})`
  );
}

// 4. Audit every built HTML route
const pages = collectHtmlFiles(DIST_DIR);
assert(pages.length >= 12, "routes", `Expected >= 12 routes, found ${pages.length}`);

const seenTitles = new Map();
const seenDescriptions = new Map();
const seenCanonicals = new Map();

for (const { route, file } of pages) {
  const html = fs.readFileSync(file, "utf8");
  const isErrorRoute = route.startsWith("/errors/");

  assert(/<html\b[^>]*\blang=["']en["']/i.test(html), route, 'Missing lang="en" on <html>');

  const titleMatch = html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtml(titleMatch[1].trim()) : "";
  assert(title.length > 0, route, "Missing <title>");
  assert(!/\|\s*Qryptex\s*\|\s*Qryptex/i.test(title), route, `Duplicate brand suffix in title: "${title}"`);
  assert(title.length <= 75, route, `Title too long (${title.length} chars): "${title}"`);
  if (seenTitles.has(title)) {
    fail(route, `Duplicate <title> "${title}" also used on ${seenTitles.get(title)}`);
  } else {
    seenTitles.set(title, route);
  }

  const desc = getMeta(html, "name", "description") ?? "";
  assert(desc.length > 0, route, "Missing meta description");
  if (!isErrorRoute) {
    assert(desc.length >= 80 && desc.length <= 170, route, `Meta description length (${desc.length}) outside 80-170 chars`);
  }
  if (seenDescriptions.has(desc)) {
    fail(route, `Duplicate meta description also used on ${seenDescriptions.get(desc)}`);
  } else {
    seenDescriptions.set(desc, route);
  }

  const robots = getMeta(html, "name", "robots") ?? "";
  const canonical = getLink(html, "canonical");
  const expectedCanonical = route === "/" ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${route}`;

  if (isErrorRoute) {
    assert(robots.includes("noindex") && robots.includes("nofollow"), route, `Error route must be noindex, nofollow (got "${robots}")`);
    assert(canonical === null, route, `noindex error route should not emit rel="canonical" (got ${canonical})`);
    assert(!sitemapUrls.has(expectedCanonical), route, "Error route must not appear in sitemap");
  } else {
    assert(robots.includes("index") && robots.includes("follow") && !robots.includes("noindex"), route, `Indexable route blocked by robots: "${robots}"`);
    assert(canonical === expectedCanonical, route, `Canonical mismatch: expected ${expectedCanonical}, got ${canonical}`);
    assert(sitemapUrls.has(expectedCanonical), route, `Indexable route missing from sitemap-0.xml: ${expectedCanonical}`);
    if (canonical) {
      if (seenCanonicals.has(canonical)) {
        fail(route, `Duplicate canonical ${canonical} also on ${seenCanonicals.get(canonical)}`);
      } else {
        seenCanonicals.set(canonical, route);
      }
    }
  }

  const ogTitle = getMeta(html, "property", "og:title");
  const ogDesc = getMeta(html, "property", "og:description");
  const ogImage = getMeta(html, "property", "og:image");
  const ogWidth = getMeta(html, "property", "og:image:width");
  const ogHeight = getMeta(html, "property", "og:image:height");
  const twCard = getMeta(html, "name", "twitter:card");
  const twImage = getMeta(html, "name", "twitter:image");

  assert(Boolean(ogTitle), route, "Missing og:title");
  assert(Boolean(ogDesc), route, "Missing og:description");
  assert(Boolean(ogImage) && ogImage.startsWith("https://"), route, `og:image must be absolute HTTPS URL (got ${ogImage})`);
  assert(Boolean(ogWidth) && Boolean(ogHeight), route, "Missing og:image:width or og:image:height");
  assert(twCard === "summary_large_image", route, `Unexpected twitter:card (${twCard})`);
  assert(Boolean(twImage) && twImage.startsWith("https://"), route, "twitter:image must be absolute HTTPS URL");
  if (ogImage) {
    assert(resolveDistAsset(ogImage), route, `og:image target missing in dist/client: ${ogImage}`);
  }

  const headings = extractHeadings(html);
  const h1s = headings.filter((h) => h.level === 1);
  assert(h1s.length === 1, route, `Expected exactly 1 <h1>, found ${h1s.length}`);
  if (headings.length > 0 && headings[0].level !== 1) {
    fail(route, `First heading in DOM is <h${headings[0].level}> ("${headings[0].text}") instead of <h1>`);
  }
  for (let i = 1; i < headings.length; i++) {
    if (headings[i].level - headings[i - 1].level > 1) {
      warn(route, `Heading level jump from H${headings[i - 1].level} ("${headings[i - 1].text}") to H${headings[i].level} ("${headings[i].text}")`);
    }
  }

  const imgTags = html.match(/<img\b[^>]*>/gi) ?? [];
  for (const imgTag of imgTags) {
    const src = getAttr(imgTag, "src") ?? "";
    const alt = getAttr(imgTag, "alt");
    const width = getAttr(imgTag, "width");
    const height = getAttr(imgTag, "height");
    assert(alt !== null && alt.trim().length > 0, route, `Image missing descriptive alt text: ${src}`);
    assert(Boolean(width) && Boolean(height), route, `Image missing explicit width/height: ${src}`);
    if (src.startsWith("/")) {
      assert(resolveDistAsset(src), route, `Broken image reference: ${src}`);
    }
  }

  const anchorTags = html.match(/<a\b[^>]*>/gi) ?? [];
  for (const aTag of anchorTags) {
    const href = getAttr(aTag, "href");
    if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:") || href.startsWith("http")) {
      continue;
    }
    assert(resolveDistAsset(href), route, `Broken internal link: ${href}`);
  }

  const schemas = extractJsonLd(html, route);
  if (!isErrorRoute) {
    assert(schemas.length === 1, route, `Expected 1 unified JSON-LD @graph script, found ${schemas.length}`);
    const rootSchema = schemas[0];
    assert(rootSchema?.["@context"] === "https://schema.org", route, "JSON-LD @context must be https://schema.org");
    const graph = Array.isArray(rootSchema?.["@graph"]) ? rootSchema["@graph"] : [];
    const types = new Set(graph.map((n) => n["@type"]));
    const ids = graph.map((n) => n["@id"]).filter(Boolean);
    assert(new Set(ids).size === ids.length, route, "Duplicate @id detected inside JSON-LD @graph");
    assert(types.has("Organization"), route, "JSON-LD @graph missing Organization");
    if (route === "/") {
      assert(types.has("WebSite"), route, "Homepage JSON-LD missing WebSite");
      assert(types.has("FAQPage"), route, "Homepage JSON-LD missing FAQPage");
    }
    if (route === "/about") assert(types.has("AboutPage"), route, "/about missing AboutPage schema");
    if (route === "/contact") assert(types.has("ContactPage"), route, "/contact missing ContactPage schema");
    if (route === "/events") assert(types.has("CollectionPage"), route, "/events missing CollectionPage schema");
    if (route.startsWith("/services/")) {
      assert(types.has("Service"), route, `${route} missing Service schema`);
      assert(types.has("BreadcrumbList"), route, `${route} missing BreadcrumbList schema`);
    }

    const serialized = JSON.stringify(rootSchema);
    assert(!serialized.includes('"/_astro/'), route, "JSON-LD contains relative /_astro/ URL");
  } else {
    assert(schemas.length === 0, route, "noindex error route should not emit structured data");
  }
}

// 5. Ephemeral local HTTP verification across routes & assets
const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath !== "/" && urlPath.endsWith("/")) {
    res.writeHead(308, { Location: urlPath.replace(/\/+$/, "") });
    res.end();
    return;
  }
  const direct = path.join(DIST_DIR, urlPath);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    res.writeHead(200);
    fs.createReadStream(direct).pipe(res);
    return;
  }
  const idx = path.join(DIST_DIR, urlPath, "index.html");
  if (fs.existsSync(idx) && fs.statSync(idx).isFile()) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    fs.createReadStream(idx).pipe(res);
    return;
  }
  res.writeHead(404);
  res.end("Not Found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
try {
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const httpTargets = [
    ...pages.map((p) => p.route),
    "/robots.txt",
    "/sitemap-index.xml",
    "/sitemap-0.xml",
    "/llms.txt",
    "/og-image.png",
    "/site.webmanifest",
    "/favicon-32x32.png",
    "/apple-touch-icon.png",
    "/icon-192.png",
    "/icon-512.png",
    "/.well-known/security.txt",
  ];
  for (const target of httpTargets) {
    const res = await fetch(`${base}${target}`, { redirect: "manual" });
    assert(res.status === 200, `http:${target}`, `Expected HTTP 200, got ${res.status}`);
  }
  const slashRes = await fetch(`${base}/about/`, { redirect: "manual" });
  assert(slashRes.status === 308 && slashRes.headers.get("location") === "/about", "http:/about/", `Expected 308 -> /about, got ${slashRes.status}`);

  const missingRes = await fetch(`${base}/nonexistent-seo-check`, { redirect: "manual" });
  assert(missingRes.status === 404, "http:404", `Expected HTTP 404 for unknown route, got ${missingRes.status}`);
} finally {
  server.close();
}

console.log(`SEO Audit scanned ${pages.length} routes, ${sitemapUrls.size} sitemap URLs, and verified HTTP serving.`);
if (warnings.length > 0) {
  console.log(`\nWarnings (${warnings.length}):`);
  for (const w of warnings) console.log(`  WARN  ${w}`);
}
if (failures.length > 0) {
  console.error(`\nFailures (${failures.length}):`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log("\nALL SEO AUDIT CHECKS PASSED.");
