/**
 * Transactional email templates for in-app notification events delivered
 * over email (Task: ZeptoMail default + notification coverage). User- and
 * event-supplied strings are HTML-escaped before interpolation.
 */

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

const CATEGORY_LABELS: Record<string, string> = {
  booking: 'Booking update',
  payment: 'Payment update',
  message: 'New message',
  review: 'Review update',
  system: 'Account update',
};

export function renderNotificationEmail(input: {
  category: string;
  title: string;
  body: string;
  actionUrl?: string;
  brandName?: string;
}): NotificationEmailContent {
  const brand = input.brandName || 'Grapper Marketplace';
  const subject = `${input.title} — ${brand}`;
  const actionUrl = input.actionUrl?.trim();

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(input.title)}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f5f5f5;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f5f5f5; padding: 40px 20px;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 8px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
          <tr>
            <td style="padding: 32px 40px 16px; text-align: center; background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); border-radius: 8px 8px 0 0;">
              <h1 style="margin: 0; color: #ffffff; font-size: 26px; font-weight: 600;">${escapeHtml(brand)}</h1>
              <p style="margin: 8px 0 0; color: rgba(255,255,255,0.85); font-size: 13px;">${escapeHtml(CATEGORY_LABELS[input.category] ?? 'Notification')}</p>
            </td>
          </tr>
          <tr>
            <td style="padding: 32px 40px;">
              <h2 style="margin: 0 0 16px; color: #333333; font-size: 22px; font-weight: 600;">${escapeHtml(input.title)}</h2>
              <p style="margin: 0 0 24px; color: #666666; font-size: 16px; line-height: 1.6; white-space: pre-line;">${escapeHtml(input.body)}</p>
              ${actionUrl ? `<p style="margin: 0 0 8px;"><a href="${escapeHtml(actionUrl)}" style="display: inline-block; padding: 12px 24px; background-color: #667eea; color: #ffffff; text-decoration: none; border-radius: 6px; font-size: 15px; font-weight: 600;">View details</a></p>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding: 24px 40px; background-color: #f8f9fa; border-radius: 0 0 8px 8px; text-align: center;">
              <p style="margin: 0; color: #999999; font-size: 12px;">© ${new Date().getFullYear()} ${escapeHtml(brand)}. All rights reserved.</p>
              <p style="margin: 8px 0 0; color: #999999; font-size: 12px;">You are receiving this because email notifications are enabled for your account.</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    input.title,
    '',
    input.body,
    actionUrl ? `View details: ${actionUrl}` : '',
    '',
    `— ${brand}`,
  ]
    .filter((line, index, arr) => line !== '' || arr[index - 1] !== '')
    .join('\n');

  return { subject, html, text };
}
