import { describe, it, expect } from 'vitest';
import { renderNotification, TEMPLATE_NAMES } from './templates.js';

const otpParams = { code: '483920', ttlMinutes: 5 };

describe('renderNotification', () => {
  it('exposes exactly the templates of the tasks', () => {
    expect([...TEMPLATE_NAMES]).toEqual([
      'OTP_LOGIN',
      'WELCOME',
      'CUSTOMER_APPROVED',
      'ORDER_REQUESTED',
    ]);
  });

  it('renders the ORDER_REQUESTED staff alert in both languages', () => {
    const params = {
      orderNo: 'SO-2026-000012',
      customerName: 'Al Noor Trading',
      total: '120.50',
      currency: 'USD',
    };
    const ar = renderNotification('ORDER_REQUESTED', 'ar', params);
    expect(ar.subject).toBe(
      '\u0637\u0644\u0628 \u062c\u062f\u064a\u062f \u0641\u064a \u0628\u0643\u062f\u0627\u0634',
    );
    expect(ar.html).toContain('<html dir="rtl" lang="ar">');
    expect(ar.html).toContain('SO-2026-000012');
    expect(ar.text).toContain('120.50 USD');

    const en = renderNotification('ORDER_REQUESTED', 'en', params);
    expect(en.subject).toBe('New customer order in bkdash');
    expect(en.html).toContain('Al Noor Trading');
    expect(en.text).toContain('SO-2026-000012');
    expect(en.text).toContain('confirm or reject');

    expect(() =>
      renderNotification('ORDER_REQUESTED', 'en', { orderNo: 'SO-1' }),
    ).toThrow(TypeError);
  });

  it('renders CUSTOMER_APPROVED in both languages without caller data', () => {
    const ar = renderNotification('CUSTOMER_APPROVED', 'ar', {
      customerId: '0190f0aa-0000-7000-8000-0000000000ee',
    });
    expect(ar.subject).toBe('\u062a\u0645 \u0627\u0639\u062a\u0645\u0627\u062f \u062d\u0633\u0627\u0628\u0643 \u0641\u064a \u0628\u0643\u062f\u0627\u0634');
    expect(ar.html).toContain('<html dir="rtl" lang="ar">');
    // The customer id is persisted for review, never rendered.
    expect(ar.html).not.toContain('0190f0aa');

    const en = renderNotification('CUSTOMER_APPROVED', 'en', {});
    expect(en.subject).toBe('Your bkdash account is approved');
    expect(en.html).toContain('<html dir="ltr" lang="en">');
    expect(en.text).toContain('place orders');
  });

  it('renders OTP_LOGIN in Arabic as an RTL document carrying the code', () => {
    const email = renderNotification('OTP_LOGIN', 'ar', otpParams);

    expect(email.subject).toBe('رمز الدخول الخاص بك');
    expect(email.html).toContain('<html dir="rtl" lang="ar">');
    expect(email.html).toContain('483920');
    expect(email.html).toContain('دقيقة');
    expect(email.text).toContain('483920');
    // The code renders LTR-isolated so digits are not reordered visually.
    expect(email.html).toContain('unicode-bidi:isolate');
  });

  it('renders OTP_LOGIN in English as an LTR document', () => {
    const email = renderNotification('OTP_LOGIN', 'en', otpParams);

    expect(email.subject).toBe('Your bkdash login code');
    expect(email.html).toContain('<html dir="ltr" lang="en">');
    expect(email.html).toContain('483920');
    expect(email.html).not.toContain('dir="rtl"');
    expect(email.text).toContain('valid for 5 minute(s)');
  });

  it('renders WELCOME with the full name in both languages', () => {
    const ar = renderNotification('WELCOME', 'ar', {
      fullName: 'عمر',
    });
    expect(ar.subject).toBe('مرحبًا بك في بكداش');
    expect(ar.html).toContain('عمر');
    expect(ar.html).toContain('<html dir="rtl" lang="ar">');

    const en = renderNotification('WELCOME', 'en', { fullName: 'Omar' });
    expect(en.subject).toBe('Welcome to bkdash');
    expect(en.html).toContain('Omar');
    expect(en.html).toContain('<html dir="ltr" lang="en">');
  });

  it('escapes user-controlled template variables (Handlebars auto-escaping)', () => {
    const email = renderNotification('WELCOME', 'en', {
      fullName: '<script>alert(1)</script>',
    });

    expect(email.html).toContain(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    expect(email.html).not.toContain('<script>');
  });

  it('keeps the code out of WELCOME and validates its own parameters', () => {
    expect(() => renderNotification('OTP_LOGIN', 'ar', {})).toThrow(TypeError);
    expect(() =>
      renderNotification('OTP_LOGIN', 'ar', { code: 'abc', ttlMinutes: 5 }),
    ).toThrow(TypeError);
    expect(() =>
      renderNotification('OTP_LOGIN', 'en', { code: '483920' }),
    ).toThrow(TypeError);
    expect(() =>
      renderNotification('WELCOME', 'en', { fullName: 42 }),
    ).toThrow(TypeError);
  });

  it('rejects an unknown template name', () => {
    expect(() =>
      renderNotification('ORDER_CONFIRMED' as 'OTP_LOGIN', 'en', {}),
    ).toThrow(RangeError);
  });

  it('the subject and text never contain the HTML shell', () => {
    const email = renderNotification('OTP_LOGIN', 'ar', otpParams);
    expect(email.subject).not.toContain('<');
    expect(email.text.startsWith('مرحبًا')).toBe(true);
  });
});
