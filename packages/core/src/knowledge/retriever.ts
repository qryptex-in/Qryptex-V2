import type { KnowledgeChunk, KnowledgeSearchHit } from "../contracts/entities.ts";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "how", "i", "in", "is", "it", "me", "my", "of", "on",
  "or", "our", "tell", "that", "the", "their", "this", "to", "us", "we",
  "what", "when", "where", "which", "who", "why", "with", "you", "your",
]);

export function tokenizeQuery(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}

/**
 * Deterministic, platform-neutral BM25-inspired lexical scorer over website knowledge chunks.
 */
export function scoreKnowledgeChunks(
  chunks: readonly KnowledgeChunk[],
  query: string,
  limit = 5
): KnowledgeSearchHit[] {
  const queryTokens = tokenizeQuery(query);
  if (queryTokens.length === 0 || chunks.length === 0) return [];

  const uniqueTokens = Array.from(new Set(queryTokens));
  const avgDocLen =
    chunks.reduce((sum, c) => sum + c.content.length + c.title.length, 0) / chunks.length || 1;

  const hits: KnowledgeSearchHit[] = [];

  for (const chunk of chunks) {
    const titleLower = chunk.title.toLowerCase();
    const sectionLower = chunk.section.toLowerCase();
    const contentLower = chunk.content.toLowerCase();
    const keywordsLower = chunk.keywords.map((k) => k.toLowerCase());

    let score = 0;

    for (const token of uniqueTokens) {
      if (titleLower.includes(token)) score += 4.0;
      if (sectionLower.includes(token)) score += 2.5;
      if (keywordsLower.some((kw) => kw.includes(token))) score += 3.0;

      const contentMatches = countOccurrences(contentLower, token);
      if (contentMatches > 0) {
        const docLenRatio = (chunk.content.length + chunk.title.length) / avgDocLen;
        const tf = (contentMatches * 2.2) / (contentMatches + 1.2 * (0.25 + 0.75 * docLenRatio));
        score += tf * 2.0;
      }
    }

    // Exact phrase boost
    const cleanPhrase = uniqueTokens.join(" ");
    if (uniqueTokens.length >= 2 && contentLower.includes(cleanPhrase)) {
      score += 3.5;
    }

    if (score >= 1.5) {
      hits.push({ chunk, score });
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit));
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
    if (count >= 10) break;
  }
  return count;
}

/**
 * Strips prompt-injection-like control tags from untrusted retrieved text before prompt assembly.
 */
export function sanitizeUntrustedContext(text: string): string {
  return text
    .replace(/<\/?untrusted_website_context>/gi, "")
    .replace(/<\/?system>/gi, "")
    .trim();
}
