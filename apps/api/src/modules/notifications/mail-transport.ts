import { createTransport } from 'nodemailer';
import type { AppConfig } from '../../config/config';

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Sends one email. Throws when the mail server refuses it or cannot be reached. */
export interface MailTransport {
  send(email: OutgoingEmail): Promise<void>;
  close?(): void;
}

export const MAIL_TRANSPORT = Symbol('MAIL_TRANSPORT');

/**
 * SMTP through nodemailer (ADR-021): STARTTLS on 587 by default, TLS from the start when SMTP_SECURE
 * is true. Signs in only when SMTP_USER is set. Returns null when email is off (SMTP_HOST empty).
 */
export function smtpTransport(config: AppConfig): MailTransport | null {
  if (!config.SMTP_HOST || !config.MAIL_FROM) return null;
  const transporter = createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    // Never log the conversation with the server: it would include the sign-in.
    logger: false,
    debug: false,
  });
  const from = config.MAIL_FROM;
  return {
    async send(email) {
      await transporter.sendMail({ from, to: email.to, subject: email.subject, text: email.text, html: email.html });
    },
    close() {
      transporter.close();
    },
  };
}

/**
 * A short, safe reason for the record: the error code and the server's reply, at most 250 characters,
 * with the SMTP user name and password removed if the server repeated them.
 */
export function shortMailError(err: unknown, secrets: (string | undefined)[] = []): string {
  const e = (err ?? {}) as { code?: unknown; responseCode?: unknown; response?: unknown; message?: unknown };
  const parts = [
    typeof e.code === 'string' ? e.code : null,
    typeof e.responseCode === 'number' ? String(e.responseCode) : null,
    typeof e.response === 'string' ? e.response : typeof e.message === 'string' ? e.message : String(err),
  ].filter(Boolean);
  let text = parts.join(' ').replace(/\s+/g, ' ').trim();
  for (const s of secrets) if (s && s.length >= 3) text = text.split(s).join('***');
  return text.length > 250 ? `${text.slice(0, 249)}…` : text || 'Unknown error';
}
