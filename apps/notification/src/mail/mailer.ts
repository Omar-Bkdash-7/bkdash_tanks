import { createTransport, type Transporter } from 'nodemailer';

/**
 * Thin wrapper around one nodemailer SMTP transport (M1.3: Mailpit in
 * development, a real provider later — 11-notification.md). The service
 * holds it behind this class so tests can fake `send` without SMTP.
 */
export interface MailerOptions {
  host: string;
  port: number;
  /** Envelope sender of every message. */
  from: string;
}

export interface SendEmailRequest {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface SentEmail {
  /** The provider's accept id (e.g. Mailpit's message id). */
  providerMessageId: string | undefined;
  accepted: readonly string[];
}

/**
 * SMTP sender. `secure: false` because Mailpit (and the later provider's
 * submission port) speaks STARTTLS/none on the MSA port; credentials, when
 * a real provider lands, belong in the environment of that task.
 */
export class Mailer {
  private readonly transporter: Transporter;
  readonly from: string;

  constructor(options: MailerOptions) {
    this.from = options.from;
    this.transporter = createTransport({
      host: options.host,
      port: options.port,
      secure: false,
      tls: { rejectUnauthorized: false },
    });
  }

  async send(request: SendEmailRequest): Promise<SentEmail> {
    const info = await this.transporter.sendMail({
      from: this.from,
      to: request.to,
      subject: request.subject,
      text: request.text,
      html: request.html,
    });
    return {
      providerMessageId: info.messageId,
      accepted: info.accepted ?? [],
    };
  }

  /** Closes the underlying SMTP connection pool. */
  async close(): Promise<void> {
    this.transporter.close();
  }
}
