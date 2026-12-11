import 'reflect-metadata';
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import axios from 'axios';
import { EmailService } from '../../src/infrastructure/email/email.service';
import {
  escapeHtml, renderAccountCodeEmail, renderBookingCheckoutEmail, renderNotificationEmail, renderWelcomeEmail,
} from '../../src/infrastructure/email/email-templates';
import { NotificationOrchestratorService } from '../../src/contexts/community/notification/application/services/notification-orchestrator.service';
import { NotificationCategory } from '../../src/contexts/community/notification/application/dto/notification-event.dto';

function fakeConfig(overrides: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    'mail.provider': 'zepto',
    'mail.zepto.apiKey': 'zeptomail-token-123',
    'mail.zepto.baseUrl': 'https://api.zeptomail.com',
    'mail.zepto.fromAddress': 'noreply@grapper.net',
    'mail.from.name': 'Grapper Marketplace',
    'mail.from.address': 'noreply@grapper.com',
    ...overrides,
  };
  return { get: (key: string) => values[key] } as any;
}

test('zepto provider posts the documented payload with Zoho-enczapikey auth', async () => {
  const calls: any[] = [];
  const original = axios.post;
  (axios as any).post = async (url: string, body: any, config: any) => {
    calls.push({ url, body, config });
    return { data: { data: [{ messageId: '1' }] }, status: 200 };
  };
  try {
    const service = new EmailService(fakeConfig());
    const ok = await service.sendEmail({
      to: 'user@example.com',
      subject: 'Hello',
      html: '<p>Hi</p>',
      text: 'Hi',
    });
    assert.equal(ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.zeptomail.com/v1.1/email');
    assert.equal(calls[0].config.headers.Authorization, 'Zoho-enczapikey zeptomail-token-123');
    assert.equal(calls[0].config.headers['Content-Type'], 'application/json');
    assert.deepEqual(calls[0].body.from, { address: 'noreply@grapper.net', name: 'Grapper Marketplace' });
    assert.deepEqual(calls[0].body.to, [{ email_address: { address: 'user@example.com' } }]);
    assert.equal(calls[0].body.subject, 'Hello');
    assert.equal(calls[0].body.htmlbody, '<p>Hi</p>');
    assert.equal(calls[0].body.textbody, 'Hi');
  } finally {
    (axios as any).post = original;
  }
});

test('zepto provider does not double-prefix an already-prefixed token', async () => {
  const calls: any[] = [];
  const original = axios.post;
  (axios as any).post = async (url: string, body: any, config: any) => {
    calls.push({ url, body, config });
    return { data: {}, status: 200 };
  };
  try {
    const service = new EmailService(fakeConfig({
      'mail.zepto.apiKey': 'Zoho-enczapikey already-prefixed',
      'mail.zepto.baseUrl': 'https://api.zeptomail.eu/',
    }));
    await service.sendEmail({ to: 'a@b.com', subject: 'S', text: 'body' });
    assert.equal(calls[0].url, 'https://api.zeptomail.eu/v1.1/email');
    assert.equal(calls[0].config.headers.Authorization, 'Zoho-enczapikey already-prefixed');
    assert.equal(calls[0].body.textbody, 'body');
    assert.equal('htmlbody' in calls[0].body, false);
  } finally {
    (axios as any).post = original;
  }
});

test('missing zepto key degrades to logged console email instead of crashing', async () => {
  let postCount = 0;
  const original = axios.post;
  (axios as any).post = async () => { postCount += 1; return { data: {} }; };
  try {
    const service = new EmailService(fakeConfig({ 'mail.zepto.apiKey': undefined }));
    const ok = await service.sendEmail({ to: 'user@example.com', subject: 'S', text: 'body' });
    assert.equal(ok, true, 'fallback reports success via console transport');
    assert.equal(postCount, 0, 'no network call without a key');
  } finally {
    (axios as any).post = original;
  }
});

test('notification templates escape event content and keep a text alternative', () => {
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  const rendered = renderNotificationEmail({
    category: 'booking',
    title: 'Booking <confirmed>',
    body: 'Your booking <script>alert(1)</script> is confirmed.',
    actionUrl: 'https://grapper.net/bookings/abc?x=1&y="2"',
    brandName: 'Grapper Marketplace',
  });
  assert.ok(rendered.subject.startsWith('Booking <confirmed> — Grapper Marketplace'));
  assert.ok(!rendered.html.includes('<script>alert(1)</script>'));
  assert.ok(rendered.html.includes('&lt;script&gt;'));
  assert.ok(rendered.html.includes('Booking &lt;confirmed&gt;'));
  assert.ok(rendered.text.includes('Your booking <script>alert(1)</script> is confirmed.'));
  assert.ok(rendered.text.includes('View details: https://grapper.net/bookings/abc?x=1&y="2"'));
  assert.ok(rendered.html.includes('Booking update'));
});

test('account and booking emails use the same masthead and keep their own instructions', () => {
  const verification = renderAccountCodeEmail('verification', '031642', '<Rae>');
  const reset = renderAccountCodeEmail('passwordReset', '031642');
  const activation = renderAccountCodeEmail('activation', '031642');
  const welcome = renderWelcomeEmail('<Rae>', 'https://grapper.net');
  const checkout = renderBookingCheckoutEmail({
    serviceTitle: 'Printing & binding',
    amount: 'NGN 950.00',
    bookingUrl: 'https://grapper.net/bookings/abc',
  });
  for (const email of [verification, reset, activation, welcome, checkout]) {
    assert.match(email.html, /https:\/\/grapper\.net\/logo\.png/);
    assert.match(email.html, /#0F4241/);
    assert.ok(email.text);
  }
  assert.match(verification.html, /Hi &lt;Rae&gt;,/);
  assert.match(verification.text, /031642/);
  assert.match(activation.html, /Enter this code to activate your account/);
  assert.doesNotMatch(activation.html, /reset your password/i);
  assert.match(checkout.html, /Printing &amp; binding/);
  assert.match(checkout.text, /Amount due: NGN 950\.00/);
});

test('notification links resolve app paths and omit unsafe schemes', () => {
  const input = {
    category: 'payment', title: 'Payment update', body: 'Your payment was received.',
    frontendUrl: 'https://grapper.net',
  };
  const relative = renderNotificationEmail({ ...input, actionUrl: '/payments/abc' });
  assert.match(relative.html, /href="https:\/\/grapper\.net\/payments\/abc"/);
  const unsafe = renderNotificationEmail({ ...input, actionUrl: 'javascript:alert(1)' });
  assert.doesNotMatch(`${unsafe.html}${unsafe.text}`, /javascript:|View details/);
});

function orchestratorHarness(prefs: Record<string, unknown>) {
  const dispatched: any[] = [];
  const emailed: any[] = [];
  const notificationService = {
    createAndDispatch: async (...args: any[]) => { dispatched.push(args); return {}; },
  } as any;
  const preferencesRepository = {
    findOne: async () => prefs,
    create: (v: any) => v,
    save: async (v: any) => v,
  } as any;
  const userRepository = {
    findOne: async () => ({ id: 'user-1', email: 'user@example.com' }),
  } as any;
  const emailService = {
    sendNotificationEmail: async (input: any) => { emailed.push(input); return true; },
  } as any;
  const orchestrator = new NotificationOrchestratorService(
    notificationService, preferencesRepository, userRepository, emailService,
  );
  return { orchestrator, dispatched, emailed };
}

const basePrefs = {
  userId: 'user-1',
  pushNotifications: true,
  emailNotifications: true,
  bookingReminders: true,
  messageNotifications: true,
  reviewNotifications: true,
  paymentNotifications: true,
};

test('orchestrator emails respecting emailNotifications independent of push toggle', async () => {
  // Email on, push off: no in-app row, email still sent.
  const emailOnly = orchestratorHarness({ ...basePrefs, pushNotifications: false });
  await emailOnly.orchestrator.notifyUser('user-1', {
    category: NotificationCategory.BOOKING,
    title: 'Booking confirmed',
    body: 'Your booking is confirmed.',
  } as any);
  assert.equal(emailOnly.dispatched.length, 0);
  assert.equal(emailOnly.emailed.length, 1);
  assert.equal(emailOnly.emailed[0].to, 'user@example.com');
  assert.equal(emailOnly.emailed[0].title, 'Booking confirmed');

  // Email off, push on: in-app dispatched, no email.
  const pushOnly = orchestratorHarness({ ...basePrefs, emailNotifications: false });
  await pushOnly.orchestrator.notifyUser('user-1', {
    category: NotificationCategory.BOOKING,
    title: 'Booking confirmed',
    body: 'Your booking is confirmed.',
  } as any);
  assert.equal(pushOnly.dispatched.length, 1);
  assert.equal(pushOnly.emailed.length, 0);
});

test('orchestrator category toggle gates both channels', async () => {
  const harness = orchestratorHarness({ ...basePrefs, bookingReminders: false });
  await harness.orchestrator.notifyUser('user-1', {
    category: NotificationCategory.BOOKING,
    title: 'Booking confirmed',
    body: 'Your booking is confirmed.',
  } as any);
  assert.equal(harness.dispatched.length, 0);
  assert.equal(harness.emailed.length, 0);
});

test('orchestrator works without an email service (optional injection)', async () => {
  const dispatched: any[] = [];
  const orchestrator = new NotificationOrchestratorService(
    { createAndDispatch: async (...args: any[]) => { dispatched.push(args); return {}; } } as any,
    {
      findOne: async () => basePrefs,
      create: (v: any) => v,
      save: async (v: any) => v,
    } as any,
    undefined as any,
    undefined as any,
  );
  await orchestrator.notifyUser('user-1', {
    category: NotificationCategory.SYSTEM,
    title: 'Hello',
    body: 'World',
  } as any);
  assert.equal(dispatched.length, 1);
});
