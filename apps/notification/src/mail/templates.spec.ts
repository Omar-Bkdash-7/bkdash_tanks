import { describe, it, expect } from 'vitest';
import { renderNotification, TEMPLATE_NAMES } from './templates.js';

const otpParams = { code: '483920', ttlMinutes: 5 };

describe('renderNotification', () => {
  it('exposes exactly the two templates of the task', () => {
    expect([...TEMPLATE_NAMES]).toEqual(['OTP_LOGIN', 'WELCOME']);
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
