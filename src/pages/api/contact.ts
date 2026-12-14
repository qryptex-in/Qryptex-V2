export const prerender = false;

import type { APIRoute } from "astro";
import { Resend } from "resend";
import { getServerEnv } from "../../lib/env";
import { jsonResponse } from "../../lib/http";

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const POST: APIRoute = async ({ request }) => {
  try {
    if (request.method !== "POST") {
      return jsonResponse({ success: false, message: "Method not allowed" }, 405);
    }

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return jsonResponse({ success: false, message: "Invalid JSON payload" }, 400);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const details = typeof body.details === "string" ? body.details.trim() : "";
    const website = typeof body.website === "string" ? body.website.trim() : "";

    // Honeypot
    if (website) {
      return jsonResponse({ success: false, message: "Bot detected" }, 400);
    }

    if (!name || !email || !details) {
      return jsonResponse({ success: false, message: "Missing required fields" }, 400);
    }

    const apiKey = (await getServerEnv("RESEND_API_KEY"))?.trim();
    if (!apiKey) {
      return jsonResponse(
        { success: false, message: "Email service is not configured." },
        503
      );
    }

    const resend = new Resend(apiKey);
    const { data, error } = await resend.emails.send({
      from: "Qryptex <noreply@qryptex.in>",
      to: ["contact@qryptex.in"],
      replyTo: email,
      subject: `New Inquiry from ${name}`,
      html: `
        <div style="font-family:Arial;padding:24px;">
          <h2>New Contact Submission</h2>
          <p><strong>Name:</strong> ${escapeHtml(name)}</p>
          <p><strong>Email:</strong> ${escapeHtml(email)}</p>
          <hr />
          <div style="white-space:pre-wrap;">${escapeHtml(details)}</div>
        </div>
      `,
    });

    if (error) {
      console.error("RESEND ERROR:", error.message);
      return jsonResponse(
        { success: false, message: error.message || "Email delivery failed" },
        500
      );
    }

    return jsonResponse({ success: true, data }, 200);
  } catch (error) {
    console.error("CONTACT API ERROR:", error instanceof Error ? error.message : "unknown");
    return jsonResponse({ success: false, message: "Internal Server Error" }, 500);
  }
};
