/**
 * Cloudflare Pages Function: POST /api/contact
 *
 * Receives the contact form as JSON and forwards it to Resend via native
 * fetch — no Resend SDK and no Astro Cloudflare adapter required.
 *
 * Configure in the Cloudflare Pages dashboard (Settings → Environment variables):
 *   RESEND_API_KEY     — Resend API key
 *   RESEND_FROM_EMAIL  — verified sender, e.g. "Wyckoff Consulting <hello@wyckoffconsulting.com>"
 *   CONTACT_TO_EMAIL   — comma-separated inboxes where inquiries are delivered (max 50)
 *   TURNSTILE_SECRET_KEY — private key for the contact form's Turnstile widget
 */

interface ContactEnv {
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  CONTACT_TO_EMAIL?: string;
  TURNSTILE_SECRET_KEY?: string;
}

interface PagesContext {
  request: Request;
  env: ContactEnv;
}

interface ContactPayload {
  name?: unknown;
  company?: unknown;
  email?: unknown;
  revenue?: unknown;
  message?: unknown;
  website?: unknown; // honeypot — real users never fill this
  "cf-turnstile-response"?: unknown;
}

interface TurnstileResult {
  success?: boolean;
  hostname?: string;
  action?: string;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseRecipientEmails(value: string): string[] {
  return value
    .split(",")
    .map((email) => email.trim())
    .filter(Boolean);
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function onRequestPost(context: PagesContext): Promise<Response> {
  const { request, env } = context;

  let payload: ContactPayload;
  try {
    payload = (await request.json()) as ContactPayload;
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return json({ error: "Invalid request body." }, 400);
  }

  // Honeypot: pretend success so bots learn nothing.
  if (payload.website) {
    return json({ ok: true });
  }

  const name = textField(payload.name);
  const email = textField(payload.email);
  const message = textField(payload.message);
  const company = textField(payload.company);
  const revenue = textField(payload.revenue);

  if (!name || !email || !message) {
    return json({ error: "Name, email, and message are required." }, 400);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 320) {
    return json({ error: "Please enter a valid email address." }, 400);
  }
  if (name.length > 200 || company.length > 200 || message.length > 5000) {
    return json({ error: "One of the fields is too long." }, 400);
  }

  const token = textField(payload["cf-turnstile-response"]);
  if (!token || token.length > 2048) {
    return json({ error: "Please complete the security check and try again." }, 400);
  }
  if (!env.TURNSTILE_SECRET_KEY) {
    return json({ error: "The security check is unavailable. Please try again shortly." }, 503);
  }

  // Verify on the server before contacting Resend. A browser check alone can be bypassed.
  try {
    const verification = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        secret: env.TURNSTILE_SECRET_KEY,
        response: token,
        remoteip: request.headers.get("CF-Connecting-IP") || undefined,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!verification.ok) throw new Error("Turnstile unavailable");
    const result = (await verification.json()) as TurnstileResult | null;
    if (
      result?.success !== true ||
      result.hostname !== new URL(request.url).hostname ||
      result.action !== "contact"
    ) {
      return json({ error: "Please complete the security check and try again." }, 403);
    }
  } catch {
    // Fail closed: verification outages must never turn into unprotected email sends.
    return json({ error: "The security check is unavailable. Please try again shortly." }, 503);
  }

  const { RESEND_API_KEY, RESEND_FROM_EMAIL, CONTACT_TO_EMAIL } = env;
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL || !CONTACT_TO_EMAIL) {
    return json({ error: "The contact form is not configured yet." }, 500);
  }

  const recipients = parseRecipientEmails(CONTACT_TO_EMAIL);
  if (recipients.length === 0 || recipients.length > 50) {
    return json({ error: "The contact form is not configured yet." }, 500);
  }

  const html = `
    <h2>New inquiry from wyckoffconsulting.com</h2>
    <p><strong>Name:</strong> ${escapeHtml(name)}</p>
    <p><strong>Company:</strong> ${escapeHtml(company) || "—"}</p>
    <p><strong>Email:</strong> ${escapeHtml(email)}</p>
    <p><strong>Annual revenue:</strong> ${escapeHtml(revenue) || "—"}</p>
    <p><strong>What's changed:</strong></p>
    <p>${escapeHtml(message).replace(/\n/g, "<br>")}</p>
  `;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: RESEND_FROM_EMAIL,
      to: recipients,
      reply_to: email,
      subject: `New inquiry — ${name}${company ? ` (${company})` : ""}`,
      html,
    }),
  });

  if (!res.ok) {
    return json({ error: "We couldn't send your message. Please try again." }, 502);
  }

  return json({ ok: true });
}
