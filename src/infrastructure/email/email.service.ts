import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { Transporter } from 'nodemailer';

export interface EmailOptions {
  to: string;
  subject: string;
  html?: string;
  text?: string;
}

import { renderAccountCodeEmail, renderNotificationEmail, renderWelcomeEmail } from './email-templates';

type MailProvider = 'smtp' | 'resend' | 'mailtrap' | 'zepto';

@Injectable()
export class EmailService {
  private transporter: Transporter;
  private resendClient: Resend;
  private readonly provider: MailProvider;
  private readonly logger = new Logger(EmailService.name);

  constructor(private configService: ConfigService) {
    this.provider = this.configService.get<MailProvider>('mail.provider') || 'smtp';
    this.initializeProvider();
  }

  private initializeProvider() {
    if (this.provider === 'zepto') {
      this.initializeZeptoClient();
      return;
    }

    if (this.provider === 'resend') {
      this.initializeResendClient();
      return;
    }

    if (this.provider === 'mailtrap') {
      this.initializeMailtrapProvider();
      return;
    }

    this.createSmtpTransporter();
  }

  private zeptoApiKey?: string;
  private zeptoBaseUrl = 'https://api.zeptomail.com';
  private zeptoFromAddress?: string;

  private initializeZeptoClient() {
    this.zeptoApiKey = this.configService.get<string>('mail.zepto.apiKey');
    this.zeptoBaseUrl = (this.configService.get<string>('mail.zepto.baseUrl') || 'https://api.zeptomail.com').replace(/\/$/, '');
    this.zeptoFromAddress = this.configService.get<string>('mail.zepto.fromAddress')
      || this.configService.get<string>('mail.from.address');
    if (!this.zeptoApiKey) {
      this.logger.warn(
        'MAIL_PROVIDER is set to zepto but ZEPTOMAIL_API_KEY is missing. Emails will be logged to console.',
      );
    }
  }

  /** ZeptoMail send-mail tokens travel as `Zoho-enczapikey <token>`; avoid double-prefixing. */
  private zeptoAuthorizationHeader(): string {
    const key = this.zeptoApiKey ?? '';
    return key.startsWith('Zoho-enczapikey') ? key : `Zoho-enczapikey ${key}`;
  }

  private initializeResendClient() {
    const resendApiKey = this.configService.get<string>('mail.resend.apiKey');
    if (!resendApiKey) {
      this.logger.warn(
        'MAIL_PROVIDER is set to resend but RESEND_API_KEY is missing. Emails will be logged to console.',
      );
      return;
    }

    this.resendClient = new Resend(resendApiKey);
  }

  private initializeMailtrapProvider() {
    const token = this.configService.get<string>('mail.mailtrap.token');
    if (!token) {
      this.logger.warn(
        'MAIL_PROVIDER is set to mailtrap but MAILTRAP_API_TOKEN is missing. Emails will be logged to console.',
      );
    }
  }

  private createSmtpTransporter() {
    const mailConfig = {
      host: this.configService.get<string>('mail.host'),
      port: this.configService.get<number>('mail.port'),
      secure: this.configService.get<boolean>('mail.secure'),
      auth: {
        user: this.configService.get<string>('mail.auth.user'),
        pass: this.configService.get<string>('mail.auth.pass'),
      },
    };

    // If no mail credentials, use console logging for development
    if (!mailConfig.auth.user || !mailConfig.auth.pass) {
      this.logger.warn(
        'Email credentials not configured. Emails will be logged to console.',
      );
      return;
    }

    this.transporter = nodemailer.createTransport(mailConfig);
  }

  async sendEmail(options: EmailOptions): Promise<boolean> {
    if (!options.html && !options.text) {
      this.logger.error('Email content is missing. Provide html and/or text body.');
      return false;
    }

    const from = {
      name: this.configService.get<string>('mail.from.name'),
      address: this.configService.get<string>('mail.from.address'),
    };

    try {
      switch (this.provider) {
        case 'zepto':
          await this.sendWithZepto(options, from);
          break;
        case 'resend':
          await this.sendWithResend(options, from);
          break;
        case 'mailtrap':
          await this.sendWithMailtrap(options, from);
          break;
        case 'smtp':
        default:
          await this.sendWithSmtp(options, from);
          break;
      }

      this.logger.log(`Email sent successfully to ${options.to} using ${this.provider}`);
      return true;
    } catch (error) {
      this.logger.error(`Failed to send email to ${options.to}:`, error);
      return false;
    }
  }

  private async sendWithSmtp(
    options: EmailOptions,
    from: { name: string; address: string },
  ): Promise<void> {
    if (!this.transporter) {
      this.logEmailInDevelopmentMode(options, from, 'smtp');
      return;
    }

    const mailOptions = {
      from: `"${from.name}" <${from.address}>`,
      to: options.to,
      subject: options.subject,
      text: options.text,
      html: options.html,
    };

    await this.transporter.sendMail(mailOptions);
  }

  private async sendWithZepto(
    options: EmailOptions,
    from: { name: string; address: string },
  ): Promise<void> {
    if (!this.zeptoApiKey) {
      this.logEmailInDevelopmentMode(options, from, 'zepto');
      return;
    }

    const payload: Record<string, unknown> = {
      from: { address: this.zeptoFromAddress || from.address, name: from.name },
      to: [{ email_address: { address: options.to } }],
      subject: options.subject,
    };
    if (options.html) payload.htmlbody = options.html;
    if (options.text) payload.textbody = options.text;

    await axios.post(`${this.zeptoBaseUrl}/v1.1/email`, payload, {
      headers: {
        Authorization: this.zeptoAuthorizationHeader(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      timeout: 15000,
    });
  }

  /**
   * Notification-event email (orchestrator channel). Rendering lives in
   * email-templates.ts; delivery failures are reported by sendEmail's
   * false return, never thrown into business transactions.
   */
  async sendNotificationEmail(input: {
    to: string;
    category: string;
    title: string;
    body: string;
    actionUrl?: string;
  }): Promise<boolean> {
    const brandName = this.configService.get<string>('mail.from.name');
    const frontendUrl = this.configService.get<string>('app.frontendUrl');
    const { subject, html, text } = renderNotificationEmail({ ...input, brandName, frontendUrl });
    return this.sendEmail({ to: input.to, subject, html, text });
  }

  private async sendWithResend(
    options: EmailOptions,
    from: { name: string; address: string },
  ): Promise<void> {
    if (!this.resendClient) {
      this.logEmailInDevelopmentMode(options, from, 'resend');
      return;
    }

    await this.resendClient.emails.send({
      from: `"${from.name}" <${from.address}>`,
      to: options.to,
      subject: options.subject,
      html: options.html,
      text: options.text,
    });
  }

  private async sendWithMailtrap(
    options: EmailOptions,
    from: { name: string; address: string },
  ): Promise<void> {
    const token = this.configService.get<string>('mail.mailtrap.token');
    const apiUrl = this.configService.get<string>('mail.mailtrap.apiUrl');

    if (!token || !apiUrl) {
      this.logEmailInDevelopmentMode(options, from, 'mailtrap');
      return;
    }

    await axios.post(
      apiUrl,
      {
        from: { email: from.address, name: from.name },
        to: [{ email: options.to }],
        subject: options.subject,
        text: options.text,
        html: options.html,
        category: 'Transactional',
      },
      {
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
      },
    );
  }

  private logEmailInDevelopmentMode(
    options: EmailOptions,
    from: { name: string; address: string },
    provider: MailProvider,
  ) {
    this.logger.log('='.repeat(60));
    this.logger.log(`EMAIL (${provider.toUpperCase()} Development Mode)`);
    this.logger.log(`To: ${options.to}`);
    this.logger.log(`Subject: ${options.subject}`);
    this.logger.log(`From: ${from.name} <${from.address}>`);
    if (options.text) {
      this.logger.log(`Text: ${options.text}`);
    }
    this.logger.log('='.repeat(60));
  }

  async sendVerificationCode(email: string, code: string, userName?: string): Promise<boolean> {
    return this.sendEmail({ to: email, ...renderAccountCodeEmail('verification', code, userName) });
  }

  async sendPasswordResetCode(email: string, code: string, userName?: string): Promise<boolean> {
    return this.sendEmail({ to: email, ...renderAccountCodeEmail('passwordReset', code, userName) });
  }

  async sendAccountActivationCode(email: string, code: string, userName?: string): Promise<boolean> {
    return this.sendEmail({ to: email, ...renderAccountCodeEmail('activation', code, userName) });
  }

  async sendWelcomeEmail(email: string, userName: string): Promise<boolean> {
    const frontendUrl = this.configService.get<string>('app.frontendUrl');
    return this.sendEmail({ to: email, ...renderWelcomeEmail(userName, frontendUrl) });
  }
}
