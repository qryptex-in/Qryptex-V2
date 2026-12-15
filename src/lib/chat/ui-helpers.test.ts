import assert from "node:assert/strict";
import test from "node:test";
import {
  parseMarkdownBlocks,
  sanitizeSafeHref,
  tokenizeInlineMarkdown,
} from "./markdown.ts";
import { formatMessageTime, getPromptsForPath } from "./prompts.ts";

test("sanitizeSafeHref allows https, http, and single-slash internal paths while blocking unsafe schemes", () => {
  assert.deepEqual(sanitizeSafeHref("https://qryptex.in/contact"), {
    href: "https://qryptex.in/contact",
    external: true,
  });
  assert.deepEqual(sanitizeSafeHref("/services/cybersecurity"), {
    href: "/services/cybersecurity",
    external: false,
  });
  assert.equal(sanitizeSafeHref("//evil.example/phish"), null);
  assert.equal(sanitizeSafeHref("javascript:alert(1)"), null);
  assert.equal(sanitizeSafeHref("data:text/html,<script>"), null);
  assert.equal(sanitizeSafeHref("   "), null);
});

test("tokenizeInlineMarkdown handles bold, italic, code, markdown links, and bare URLs cleanly", () => {
  const tokens = tokenizeInlineMarkdown(
    "Review **Zero Trust** in [AI Solutions](/services/ai-solutions) or `tls13` via https://qryptex.in/contact."
  );

  assert.deepEqual(tokens, [
    { type: "text", text: "Review " },
    { type: "bold", text: "Zero Trust" },
    { type: "text", text: " in " },
    {
      type: "link",
      label: "AI Solutions",
      href: "/services/ai-solutions",
      external: false,
    },
    { type: "text", text: " or " },
    { type: "code", text: "tls13" },
    { type: "text", text: " via " },
    {
      type: "link",
      label: "https://qryptex.in/contact",
      href: "https://qryptex.in/contact",
      external: true,
    },
    { type: "text", text: "." },
  ]);
});

test("tokenizeInlineMarkdown neutralizes unsafe markdown link schemes and preserves parenthesized URLs", () => {
  const unsafeTokens = tokenizeInlineMarkdown("Click [here](javascript:alert(1)) safely");
  assert.deepEqual(unsafeTokens, [
    { type: "text", text: "Click " },
    { type: "text", text: "here" },
    { type: "text", text: " safely" },
  ]);

  const wikiTokens = tokenizeInlineMarkdown(
    "Read [NIST PQC](https://en.wikipedia.org/wiki/Post-quantum_cryptography_(NIST)) now"
  );
  assert.deepEqual(wikiTokens, [
    { type: "text", text: "Read " },
    {
      type: "link",
      label: "NIST PQC",
      href: "https://en.wikipedia.org/wiki/Post-quantum_cryptography_(NIST)",
      external: true,
    },
    { type: "text", text: " now" },
  ]);
});

test("parseMarkdownBlocks extracts code fences with language, quotes, lists, headings, and paragraphs", () => {
  const input = [
    "### Security Checklist",
    "",
    "> Zero data retention by default.",
    "",
    "- Application security",
    "- Post-quantum readiness",
    "",
    "1. Discovery",
    "2. Red team validation",
    "",
    "```ts",
    "const zeroTrust = true;",
    "```",
  ].join("\n");

  const blocks = parseMarkdownBlocks(input);
  assert.deepEqual(blocks, [
    { type: "heading", text: "Security Checklist" },
    { type: "quote", lines: ["Zero data retention by default."] },
    { type: "ul", items: ["Application security", "Post-quantum readiness"] },
    { type: "ol", items: ["Discovery", "Red team validation"] },
    { type: "code", language: "ts", code: "const zeroTrust = true;" },
  ]);
});

test("getPromptsForPath returns route-specific prompts and falls back cleanly", () => {
  const aiPrompts = getPromptsForPath("/services/ai-solutions/");
  assert.equal(aiPrompts.length, 4);
  assert.match(aiPrompts[0]?.topic ?? "", /Private RAG/i);

  const defaultPrompts = getPromptsForPath("/unknown-route");
  assert.equal(defaultPrompts.length, 4);
  assert.equal(defaultPrompts[0]?.topic, "Cybersecurity");
});

test("formatMessageTime returns a non-empty localized time string", () => {
  const out = formatMessageTime(new Date("2026-12-15T10:30:00Z"));
  assert.ok(out.length > 0);
});
