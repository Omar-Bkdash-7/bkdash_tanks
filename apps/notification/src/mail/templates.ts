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

export const TEMPLATE_NAMES = [
  'OTP_LOGIN',
  'WELCOME',
  'CUSTOMER_APPROVED',
  'ORDER_REQUESTED',
] as const;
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

/** Parameters of the `ORDER_REQUESTED` staff alert (M4.4). */
export interface OrderRequestedParams {
  orderNo: string;
  customerName: string;
  total: string;
  currency: string;
}

/** One template in one language: subject plus both bodies. */
interface TemplateSet {
  subject: HandlebarsTemplateDelegate;
  body: HandlebarsTemplateDelegate;
  text: HandlebarsTemplateDelegate;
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

const otpLogin: Record<Locale, TemplateSet> = {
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

const welcome: Record<Locale, TemplateSet> = {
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

/**
 * Sent when staff approve a self-registered customer (M4.3,
 * `sales.customer.approved.v1`). No parameters: the message says the account
 * is approved and what it can do now, and 11-notification.md keeps
 * persisted params to what the email shows.
 */
const customerApproved: Record<Locale, TemplateSet> = {
  ar: {
    subject: Handlebars.compile('\u062a\u0645 \u0627\u0639\u062a\u0645\u0627\u062f \u062d\u0633\u0627\u0628\u0643 \u0641\u064a \u0628\u0643\u062f\u0627\u0634'),
    body: Handlebars.compile(
      '<p>\u0645\u0631\u062d\u0628\u064b\u0627\u060c</p>' +
        '<p>\u062a\u0645 \u0627\u0639\u062a\u0645\u0627\u062f \u062d\u0633\u0627\u0628\u0643 \u0643\u0639\u0645\u064a\u0644 \u0641\u064a \u0646\u0638\u0627\u0645 \u0628\u0643\u062f\u0627\u0634. \u064a\u0645\u0643\u0646\u0643 \u0627\u0644\u0622\u0646 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u062f\u062e\u0648\u0644\u060c' +
        '\u0648\u0627\u0644\u0627\u0637\u0644\u0627\u0639 \u0639\u0644\u0649 \u0623\u0633\u0639\u0627\u0631\u0643\u060c \u0648\u0625\u0646\u0634\u0627\u0621 \u0637\u0644\u0628\u0627\u062a\u0643.</p>',
    ),
    text: Handlebars.compile(
      '\u0645\u0631\u062d\u0628\u064b\u0627\u060c\n\n' +
        '\u062a\u0645 \u0627\u0639\u062a\u0645\u0627\u062f \u062d\u0633\u0627\u0628\u0643 \u0643\u0639\u0645\u064a\u0644 \u0641\u064a \u0646\u0638\u0627\u0645 \u0628\u0643\u062f\u0627\u0634. \u064a\u0645\u0643\u0646\u0643 \u0627\u0644\u0622\u0646 \u062a\u0633\u062c\u064a\u0644 \u0627\u0644\u062f\u062e\u0648\u0644\u060c' +
        '\u0648\u0627\u0644\u0627\u0637\u0644\u0627\u0639 \u0639\u0644\u0649 \u0623\u0633\u0639\u0627\u0631\u0643\u060c \u0648\u0625\u0646\u0634\u0627\u0621 \u0637\u0644\u0628\u0627\u062a\u0643.',
    ),
  },
  en: {
    subject: Handlebars.compile('Your bkdash account is approved'),
    body: Handlebars.compile(
      '<p>Hello,</p>' +
        '<p>Your customer account has been approved. You can now sign in,' +
        'see your prices and place orders.</p>',
    ),
    text: Handlebars.compile(
      'Hello,\n\n' +
        'Your customer account has been approved. You can now sign in,' +
        'see your prices and place orders.',
    ),
  },
};

/**
 * The staff alert of M4.4: a customer placed an order from the app, so the
 * people who may confirm it (`sales:write`, 11-notification.md rule 3) get a
 * short message with the number and the total.
 */
const orderRequested: Record<Locale, TemplateSet> = {
  ar: {
    subject: Handlebars.compile('\u0637\u0644\u0628 \u062c\u062f\u064a\u062f \u0641\u064a \u0628\u0643\u062f\u0627\u0634'),
    body: Handlebars.compile('<p>\u0645\u0631\u062d\u0628\u064b\u0627\u060c</p><p>\u0648\u0635\u0644 \u0637\u0644\u0628 \u062c\u062f\u064a\u062f \u0645\u0646 \u0627\u0644\u0639\u0645\u064a\u0644 {{customerName}}:</p><p>\u0631\u0642\u0645 \u0627\u0644\u0637\u0644\u0628: {{orderNo}}<br>\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a: {{total}} {{currency}}</p><p>\u064a\u0631\u062c\u0649 \u0645\u0631\u0627\u062c\u0639\u0629 \u0627\u0644\u0637\u0644\u0628 \u0645\u0646 \u0644\u0648\u062d\u0629 \u0627\u0644\u0637\u0644\u0628\u0627\u062a \u0644\u062a\u0623\u0643\u064a\u062f\u0647 \u0623\u0648 \u0631\u0641\u0636\u0647.</p>'),
    text: Handlebars.compile('\u0645\u0631\u062d\u0628\u064b\u0627\u060c\n\n\u0648\u0635\u0644 \u0637\u0644\u0628 \u062c\u062f\u064a\u062f \u0645\u0646 \u0627\u0644\u0639\u0645\u064a\u0644 {{customerName}}.\n\u0631\u0642\u0645 \u0627\u0644\u0637\u0644\u0628: {{orderNo}}\n\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a: {{total}} {{currency}}\n\n\u064a\u0631\u062c\u0649 \u0645\u0631\u0627\u062c\u0639\u0629 \u0627\u0644\u0637\u0644\u0628 \u0645\u0646 \u0644\u0648\u062d\u0629 \u0627\u0644\u0637\u0644\u0628\u0627\u062a \u0644\u062a\u0623\u0643\u064a\u062f\u0647 \u0623\u0648 \u0631\u0641\u0636\u0647.'),
  },
  en: {
    subject: Handlebars.compile('New customer order in bkdash'),
    body: Handlebars.compile(
      '<p>Hello,</p>' +
        '<p>{{customerName}} placed a new order:</p>' +
        '<p>Order: {{orderNo}}<br>Total: {{total}} {{currency}}</p>' +
        '<p>Review it in the orders board to confirm or reject it.</p>',
    ),
    text: Handlebars.compile(
      'Hello,\n\n' +
        '{{customerName}} placed a new order.\n' +
        'Order: {{orderNo}}\n' +
        'Total: {{total}} {{currency}}\n\n' +
        'Review it in the orders board to confirm or reject it.',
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

/** CUSTOMER_APPROVED shows no caller data: nothing to validate, nothing used. */
function asCustomerApprovedParams(
  _params: Record<string, unknown>,
  _template: TemplateName,
): Record<string, never> {
  return {};
}

function asOrderRequestedParams(
  params: Record<string, unknown>,
  template: TemplateName,
): OrderRequestedParams {
  const fields = ['orderNo', 'customerName', 'total', 'currency'] as const;
  for (const field of fields) {
    if (typeof params[field] !== 'string' || params[field] === '') {
      throw new TypeError(
        `${template} requires { orderNo, customerName, total, currency }`,
      );
    }
  }
  return {
    orderNo: params['orderNo'] as string,
    customerName: params['customerName'] as string,
    total: params['total'] as string,
    currency: params['currency'] as string,
  };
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

  const sets: Record<TemplateName, Record<Locale, TemplateSet>> = {
    OTP_LOGIN: otpLogin,
    WELCOME: welcome,
    CUSTOMER_APPROVED: customerApproved,
    ORDER_REQUESTED: orderRequested,
  };
  const chosen = sets[template][locale];
  const rtl = locale === 'ar';
  const dir = rtl ? 'rtl' : 'ltr';
  const values =
    template === 'OTP_LOGIN'
      ? asOtpLoginParams(params, template)
      : template === 'WELCOME'
        ? asWelcomeParams(params, template)
        : template === 'ORDER_REQUESTED'
          ? asOrderRequestedParams(params, template)
          : asCustomerApprovedParams(params, template);

  return {
    subject: chosen.subject({}).trim(),
    html: shell({
      dir,
      lang: locale,
      rtl,
      inner: chosen.body(values),
      footer: footers[locale],
    }),
    text: (chosen.text(values) as string).trim(),
  };
}
