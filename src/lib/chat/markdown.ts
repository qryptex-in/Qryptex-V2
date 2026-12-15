export type InlineToken =
  | { type: "text"; text: string }
  | { type: "bold"; text: string }
  | { type: "italic"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; label: string; href: string; external: boolean };

export type MarkdownBlock =
  | { type: "code"; language: string; code: string }
  | { type: "heading"; text: string }
  | { type: "quote"; lines: string[] }
  | { type: "ul"; items: string[] }
  | { type: "ol"; items: string[] }
  | { type: "hr" }
  | { type: "paragraph"; lines: string[] };

/**
 * Validates and normalizes link targets so only safe http(s) URLs or
 * same-origin relative paths (starting with single `/`) are rendered as links.
 */
export function sanitizeSafeHref(
  rawUrl: string
): { href: string; external: boolean } | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return { href: trimmed, external: false };
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return { href: parsed.toString(), external: true };
    }
  } catch {
    return null;
  }

  return null;
}

function splitTrailingUrlPunctuation(rawUrl: string): {
  url: string;
  trailing: string;
} {
  let url = rawUrl;
  let trailing = "";
  while (/[.,;:!?)]$/.test(url)) {
    const lastChar = url.slice(-1);
    if (lastChar === ")") {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes <= opens) break;
    }
    trailing = lastChar + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

/**
 * Tokenizes inline markdown (`[label](url)`, `**bold**`, `*italic*`, `` `code` ``, bare URLs)
 * into structured tokens for safe DOM creation without `innerHTML`.
 */
export function tokenizeInlineMarkdown(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  const tokenRegex =
    /(\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*|`[^`\n]+`|https?:\/\/[^\s<>"']+)/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ type: "text", text: text.slice(lastIndex, match.index) });
    }

    const token = match[0];
    const mdLink = /^\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)$/.exec(token);

    if (mdLink) {
      const label = mdLink[1] ?? "";
      const target = mdLink[2] ?? "";
      const safe = sanitizeSafeHref(target);
      if (safe) {
        tokens.push({
          type: "link",
          label,
          href: safe.href,
          external: safe.external,
        });
      } else {
        tokens.push({ type: "text", text: label });
      }
    } else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      tokens.push({ type: "bold", text: token.slice(2, -2) });
    } else if (token.startsWith("*") && token.endsWith("*") && token.length > 2) {
      tokens.push({ type: "italic", text: token.slice(1, -1) });
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      tokens.push({ type: "code", text: token.slice(1, -1) });
    } else if (/^https?:\/\//i.test(token)) {
      const { url, trailing } = splitTrailingUrlPunctuation(token);
      const safe = sanitizeSafeHref(url);
      if (safe) {
        tokens.push({
          type: "link",
          label: url,
          href: safe.href,
          external: true,
        });
      } else {
        tokens.push({ type: "text", text: url });
      }
      if (trailing) {
        tokens.push({ type: "text", text: trailing });
      }
    } else {
      tokens.push({ type: "text", text: token });
    }

    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push({ type: "text", text: text.slice(lastIndex) });
  }

  return tokens;
}

/**
 * Parses assistant response text into block-level structures.
 * Handles fenced code blocks (even unclosed during partial responses),
 * headings, blockquotes, horizontal rules, ordered/unordered lists, and paragraphs.
 */
export function parseMarkdownBlocks(input: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const segments = input.split(/(```[\s\S]*?```)/g);

  for (const segment of segments) {
    if (!segment) continue;

    if (segment.startsWith("```") && segment.endsWith("```") && segment.length >= 6) {
      const body = segment.slice(3, -3);
      const langMatch = /^([a-zA-Z0-9_+#.-]+)?\r?\n([\s\S]*)$/.exec(body);
      const language = (langMatch?.[1] ?? "").trim();
      const code = (langMatch ? langMatch[2] : body).trimEnd().replace(/^\r?\n/, "");
      blocks.push({ type: "code", language, code });
      continue;
    }

    const rawBlocks = segment.trim().split(/\n{2,}/);
    for (const rawBlock of rawBlocks) {
      const trimmed = rawBlock.trim();
      if (!trimmed) continue;

      if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
        blocks.push({ type: "hr" });
        continue;
      }

      const lines = trimmed.split(/\r?\n/);

      if (lines.every((line) => /^\s*>\s?/.test(line))) {
        blocks.push({
          type: "quote",
          lines: lines.map((line) => line.replace(/^\s*>\s?/, "")),
        });
        continue;
      }

      if (lines.every((line) => /^\s*[-*•]\s+/.test(line))) {
        blocks.push({
          type: "ul",
          items: lines.map((line) => line.replace(/^\s*[-*•]\s+/, "")),
        });
        continue;
      }

      if (lines.every((line) => /^\s*\d+\.\s+/.test(line))) {
        blocks.push({
          type: "ol",
          items: lines.map((line) => line.replace(/^\s*\d+\.\s+/, "")),
        });
        continue;
      }

      if (lines.length === 1 && /^#{1,4}\s+/.test(lines[0] ?? "")) {
        blocks.push({
          type: "heading",
          text: (lines[0] ?? "").replace(/^#{1,4}\s+/, ""),
        });
        continue;
      }

      blocks.push({ type: "paragraph", lines });
    }
  }

  return blocks;
}
