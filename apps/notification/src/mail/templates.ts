import Handlebars from 'handlebars';

/**
 * The Handlebars email templates of M1.3 (docs/tasks/m1.md, design
 * 11-notification.md): `OTP_LOGIN` and `WELCOME`, each in Arabic (RTL) and
 * English (LTR). Rendering is a pure function of (template, locale,
 * params) so the service can render straight from the row it recorded.
 *
 * The OTP code is interpolated ONLY into the rendered email. Template
 * parameters persisted in `notifications.params` must be code-free — the
 * caller's responsibility (11-notification.md: "params never contains an
 * OTP"), enforced by the service and asserted by tests.
 */

export const TEMPLATE_NAMES = ['OTP_LOGIN', 'WELCOME'] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];

/** Language of a message: `ar` (default, RTL), `en` (LTR). */
export type Locale = 'ar' | 'en';

export interface RenderedEmail {
  subject: string;
  html: string;
  /** Plain-text fallback for MUAs that do not accept HTML. */
  text: string;
}

/** Parameters of the `OTP_LOGIN` template — the code rides the command. */
export interface OtpLoginParams {
  code: string;
  /** Validity shown in the email (the command's ttlSeconds / 60). */
  ttlMinutes: number;
}

/** Parameters of the `WELCOME` template. */
export interface WelcomeParams {
  fullName?: string;
}

/**
 * The HTML shell: `<dir>`/`<lang>` carry the document's writing direction —
 * `rtl`+`ar` for Arabic, `ltr`+`en` for English — so MUAs lay the text out
 * correctly without per-element hacks.
 */
const shell = Handlebars.compile<Record<string, unknown>>(
  [
    '<!doctype html>',
    '<html dir="{{dir}}" lang="{{lang}}">',
    '<body style="margin:0;padding:24px;background-color:#f4f5f7;',
    'font-family:Arial,' +
      '{{#if rtl}}Tahoma{{else}}Helvetica{{/if}},sans-serif;color:#1f2937;">',
    '<div style="max-width:480px;margin:0 auto;background-color:#ffffff;',
    'border-radius:8px;padding:32px;">{{{inner}}}</div>',
    '<p style="max-width:480px;margin:16px auto 0;font-size:12px;color:#6b7280;">',
    '{{footer}}</p>',
    '</body>',
    '</html>',
  ].join(''),
);

const otpLogin: Record<Locale, { subject: HandlebarsTemplateDelegate; body: HandlebarsTemplateDelegate; text: HandlebarsTemplateDelegate }> = {
  ar: {
    subject: Handlebars.compile('رمز الدخول الخاص بك'),
    body: Handlebars.compile(
      '<p>مرحبًا،</p>' +
        '<p>رمز الدخول الخاص بك هو:</p>' +
        '<p style="font-size:30px;letter-spacing:8px;font-weight:bold;direction:ltr;unicode-bidi:isolate;">{{code}}</p>' +
        '<p>هذا الرمز صالح لمدة {{ttlMinutes}} دقيقة. لا تشاركه مع أي شخص،' +
        'ولن يطلبه منك فريق بكداش مطلقًا.</p>',
    ),
    text: Handlebars.compile(
      'مرحبًا،\n\n' +
        'رمز الدخول الخاص بك هو: {{code}}\n\n' +
        'هذا الرمز صالح لمدة {{ttlMinutes}} دقيقة. لا تشاركه مع أي شخص،' +
        'ولن يطلبه منك فريق بكداش مطلقًا.',
    ),
  },
  en: {
    subject: Handlebars.compile('Your bkdash login code'),
    body: Handlebars.compile(
      '<p>Hello,</p>' +
        '<p>Your login code is:</p>' +
        '<p style="font-size:30px;letter-spacing:8px;font-weight:bold;">{{code}}</p>' +
        '<p>This code is valid for {{ttlMinutes}} minute(s). Never share it' +
        ' — the bkdash team will never ask for it.</p>',
    ),
    text: Handlebars.compile(
      'Hello,\n\n' +
        'Your login code is: {{code}}\n\n' +
        'This code is valid for {{ttlMinutes}} minute(s). Never share it' +
        ' — the bkdash team will never ask for it.',
    ),
  },
};

const welcome: Record<Locale, { subject: HandlebarsTemplateDelegate; body: HandlebarsTemplateDelegate; text: HandlebarsTemplateDelegate }> = {
  ar: {
    subject: Handlebars.compile('مرحبًا بك في بكداش'),
    body: Handlebars.compile(
      '<p>مرحبًا {{fullName}}،</p>' +
        '<p>تم إنشاء حسابك في نظام بكداش بنجاح. يمكنك الآن تسجيل الدخول' +
        'والبدء باستخدام الخدمة.</p>',
    ),
    text: Handlebars.compile(
      'مرحبًا {{fullName}}،\n\n' +
        'تم إنشاء حسابك في نظام بكداش بنجاح. يمكنك الآن تسجيل الدخول' +
        'والبدء باستخدام الخدمة.',
    ),
  },
  en: {
    subject: Handlebars.compile('Welcome to bkdash'),
    body: Handlebars.compile(
      '<p>Hello {{fullName}},</p>' +
        '<p>Your bkdash account has been created. You can now sign in and' +
        'start using the service.</p>',
    ),
    text: Handlebars.compile(
      'Hello {{fullName}},\n\n' +
        'Your bkdash account has been created. You can now sign in and' +
        'start using the service.',
    ),
  },
};

const footers: Record<Locale, string> = {
  ar: 'رسالة آلية من نظام بكداش — لا تردّ على هذا البريد.',
  en: 'Automated message from bkdash — please do not reply.',
};

/**
 * Validates the parameters of one template and narrows them; throws a
 * `TypeError` naming the template when a parameter is missing or ill-typed,
 * so a bad row fails loudly instead of sending a half-empty message.
 */
function asOtpLoginParams(
  params: Record<string, unknown>,
  template: TemplateName,
): OtpLoginParams {
  const code = params['code'];
  const ttlMinutes = params['ttlMinutes'];
  if (typeof code !== 'string' || !/^\d+$/.test(code)) {
    throw new TypeError(
      `${template} requires { code: string (digits), ttlMinutes: number }`,
    );
  }
  if (typeof ttlMinutes !== 'number' || !Number.isFinite(ttlMinutes)) {
    throw new TypeError(
      `${template} requires { code: string (digits), ttlMinutes: number }`,
    );
  }
  return { code, ttlMinutes };
}

function asWelcomeParams(
  params: Record<string, unknown>,
  template: TemplateName,
): WelcomeParams {
  const fullName = params['fullName'];
  if (fullName !== undefined && typeof fullName !== 'string') {
    throw new TypeError(`${template} requires { fullName?: string }`);
  }
  return { fullName };
}

/**
 * Renders one notification email. Throws a `RangeError` on an unknown
 * template and `TypeError` on missing/ill-typed parameters, so a bad row
 * fails loudly instead of sending a half-empty message.
 */
export function renderNotification(
  template: TemplateName,
  locale: Locale,
  params: Record<string, unknown> = {},
): RenderedEmail {
  if (!TEMPLATE_NAMES.includes(template)) {
    throw new RangeError(`Unknown notification template: ${template}`);
  }

  const set = template === 'OTP_LOGIN' ? otpLogin : welcome;
  const chosen = set[locale];
  const rtl = locale === 'ar';
  const dir = rtl ? 'rtl' : 'ltr';

  const inner =
    template === 'OTP_LOGIN'
      ? chosen.body(asOtpLoginParams(params, template))
      : chosen.body(asWelcomeParams(params, template));

  return {
    subject: chosen.subject({}).trim(),
    html: shell({
      dir,
      lang: locale,
      rtl,
      inner,
      footer: footers[locale],
    }),
    text:
      template === 'OTP_LOGIN'
        ? (chosen.text(asOtpLoginParams(params, template)) as string).trim()
        : (chosen.text(asWelcomeParams(params, template)) as string).trim(),
  };
}
