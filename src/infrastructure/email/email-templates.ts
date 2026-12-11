const brandLogoUrl = 'https://grapper.net/logo.png';
const defaultBrand = 'Grapper Marketplace';
const palette = {
  brand: '#0F4241',
  ink: '#122D29',
  muted: '#4D625E',
  canvas: '#EEF4F2',
  surface: '#FFFFFF',
  line: '#D6E3DF',
};
const font = "Arial, 'Helvetica Neue', sans-serif";

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface NotificationEmailContent {
  subject: string;
  html: string;
  text: string;
}

interface EmailContent {
  title: string;
  paragraphs: string[];
  brandName?: string;
  note?: string;
  code?: string;
  amount?: string;
  action?: { label: string; url?: string };
  frontendUrl?: string;
}

function emailLink(url?: string, frontendUrl?: string): string | undefined {
  const value = url?.trim();
  if (!value || /[\u0000-\u001f\u007f\\]/.test(value)) return;
  try {
    const absolute = /^https?:\/\//i.test(value);
    if (!absolute && (!frontendUrl || !/^\/(?!\/)/.test(value))) return;
    const parsed = absolute ? new URL(value) : new URL(value, frontendUrl);
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
    return absolute ? value : parsed.href;
  } catch {
    return;
  }
}

function renderEmail(input: EmailContent): Pick<NotificationEmailContent, 'html' | 'text'> {
  const brand = input.brandName || defaultBrand;
  const url = emailLink(input.action?.url, input.frontendUrl);
  const action = url && input.action ? { label: input.action.label, url } : undefined;
  const paragraphs = input.paragraphs.map(paragraph =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:${palette.muted};overflow-wrap:break-word;">${escapeHtml(paragraph).replace(/\r\n?|\n/g, '<br>')}</p>`,
  ).join('\n');
  const actionHtml = action ? `
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr><td bgcolor="${palette.brand}" style="border-radius:6px;mso-padding-alt:13px 20px;">
                  <a href="${escapeHtml(action.url)}" style="display:inline-block;padding:13px 20px;font-size:16px;line-height:20px;font-weight:bold;text-decoration:none;color:${palette.surface};mso-padding-alt:0;">${escapeHtml(action.label)}</a>
                </td></tr>
              </table>` : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(input.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:${palette.canvas};font-family:${font};">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${palette.canvas}">
    <tr><td align="center" style="padding:28px 14px;">
      <!--[if mso]><table role="presentation" width="560" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;table-layout:fixed;border:1px solid ${palette.line};">
        <tr><td bgcolor="${palette.brand}" style="padding:18px 24px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td width="44" valign="middle"><img src="${brandLogoUrl}" width="36" height="36" alt="" style="display:block;border:0;border-radius:6px;"></td>
              <td valign="middle" style="font-family:${font};font-size:16px;line-height:22px;font-weight:bold;color:${palette.surface};">${escapeHtml(brand)}</td>
            </tr>
          </table>
        </td></tr>
        <tr><td bgcolor="${palette.surface}" style="padding:28px 24px 24px;font-family:${font};">
          <h1 style="margin:0 0 16px;font-size:28px;line-height:1.15;letter-spacing:-0.6px;color:${palette.ink};overflow-wrap:break-word;">${escapeHtml(input.title)}</h1>
          ${paragraphs}
          ${input.code ? `<p style="margin:4px 0 0;padding:12px 16px;background-color:${palette.canvas};font-size:28px;line-height:1.3;font-weight:bold;font-variant-numeric:tabular-nums;letter-spacing:4px;color:${palette.brand};overflow-wrap:break-word;">${escapeHtml(input.code)}</p>` : ''}
          ${input.amount ? `<p style="margin:0 0 18px;padding-top:14px;border-top:1px solid ${palette.line};font-size:16px;line-height:1.55;color:${palette.ink};">Amount due: <strong style="font-variant-numeric:tabular-nums;">${escapeHtml(input.amount)}</strong></p>` : ''}
          ${actionHtml}
        </td></tr>
        <tr><td bgcolor="${palette.surface}" style="padding:16px 24px 20px;border-top:1px solid ${palette.line};font-family:${font};color:${palette.muted};font-size:14px;line-height:1.5;">
          ${input.note ? `<p style="margin:0 0 8px;">${escapeHtml(input.note)}</p>` : ''}
          <p style="margin:0;">© ${new Date().getFullYear()} ${escapeHtml(brand)}</p>
        </td></tr>
      </table>
      <!--[if mso]></td></tr></table><![endif]-->
    </td></tr>
  </table>
</body>
</html>`;
  const text = [
    input.title,
    ...input.paragraphs,
    input.code,
    input.amount ? `Amount due: ${input.amount}` : undefined,
    action ? `${action.label}: ${action.url}` : undefined,
    input.note,
    brand,
  ].filter(Boolean).join('\n\n');
  return { html, text };
}

const categoryLabels = new Map([
  ['booking', 'Booking update'],
  ['payment', 'Payment update'],
  ['message', 'New message'],
  ['review', 'Review update'],
  ['system', 'Account update'],
]);

export function renderNotificationEmail(input: {
  category: string;
  title: string;
  body: string;
  actionUrl?: string;
  brandName?: string;
  frontendUrl?: string;
}): NotificationEmailContent {
  const brand = input.brandName || defaultBrand;
  return {
    subject: `${input.title} — ${brand}`,
    ...renderEmail({
      title: input.title,
      paragraphs: [input.body],
      brandName: brand,
      frontendUrl: input.frontendUrl,
      action: { label: 'View details', url: input.actionUrl },
      note: `${categoryLabels.get(input.category) ?? 'Notification'}. Email notifications are enabled for your account.`,
    }),
  };
}

const codeMessages = {
  verification: { subject: 'Verify Your Email', title: 'Verify your email', instruction: 'Enter this code to verify your email address.' },
  passwordReset: { subject: 'Reset Your Password', title: 'Reset your password', instruction: 'Enter this code to reset your password.' },
  activation: { subject: 'Activate Your Account', title: 'Activate your account', instruction: 'Enter this code to activate your account.' },
};

export function renderAccountCodeEmail(kind: keyof typeof codeMessages, code: string, userName?: string): NotificationEmailContent {
  const message = codeMessages[kind];
  return {
    subject: `${message.subject} - ${defaultBrand}`,
    ...renderEmail({
      title: message.title,
      paragraphs: [...(userName ? [`Hi ${userName},`] : []), `${message.instruction} It expires in 15 minutes.`],
      code,
      note: 'If you didn’t request this code, you can ignore this email.',
    }),
  };
}

export function renderWelcomeEmail(userName: string, frontendUrl?: string): NotificationEmailContent {
  return {
    subject: 'Welcome to Grapper Marketplace!',
    ...renderEmail({
      title: 'Welcome to Grapper',
      paragraphs: [
        ...(userName ? [`Hi ${userName},`] : []),
        'Your account is ready. Explore services, find a provider, and book what you need.',
      ],
      action: { label: 'Explore Grapper', url: frontendUrl },
    }),
  };
}

export function renderBookingCheckoutEmail(input: {
  serviceTitle?: string;
  amount: string;
  bookingUrl?: string;
}): NotificationEmailContent {
  return {
    subject: `Your booking is confirmed${input.serviceTitle ? `: ${input.serviceTitle}` : ''}`,
    ...renderEmail({
      title: 'Pay for your booking',
      paragraphs: [input.serviceTitle
        ? `Your booking for ${input.serviceTitle} is confirmed and ready for payment.`
        : 'Your booking is confirmed and ready for payment.'],
      amount: input.amount,
      action: { label: 'Open booking', url: input.bookingUrl },
    }),
  };
}
