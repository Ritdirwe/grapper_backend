import { BadRequestException } from '@nestjs/common';

const emailAddress = /\b[\w.%+-]+@[\w-]+(?:\.[\w-]+)+\b/i;
const phoneOrAccountNumber = /(?<!\w)(?:\d{10,15}|\+\s*(?:\(?\d\)?[ .\t-]?){9,14}\d|0(?:\d[ .\t-]?){9}\d|\(?\d{3}\)?[ .\t-]\d{3}[ .\t-]\d{4})(?!\w)/u;
const contactLink = /(?:\b(?:tel|sms|mailto|whatsapp|tg):|\b(?:wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com|t\.me|telegram\.me|signal\.me|discord\.gg|discord\.com\/(?:invite|users)|m\.me|messenger\.com\/t|instagram\.com\/|facebook\.com\/|zoom\.us\/j|meet\.google\.com\/|paypal\.me|paypal\.com\/paypalme|cash\.app\/\$|venmo\.com\/|wise\.com\/pay)\b)/i;
const contactRequest = /\b(?:contact|call|e-?mail|message|dm|text|reach|find|add)\s+(?:me|us)\s+(?:on|at|via|through)\s+(?:whats\s*app|telegram|signal|discord|instagram|facebook|messenger|skype|snapchat|zoom|gmail|my\s+(?:e-?mail|number))\b/i;
const outsidePayment = /\b(?:(?:pay|send\s+(?:the\s+)?(?:payment|deposit|balance))\s+(?:me|us)\s+(?:directly|outside|off[- ]platform|(?:on|via|through|using|by)\s+(?:paypal|venmo|cash\s*app|zelle|wise|bank\s+transfer|crypto))|(?:pay|payment)\s+(?:outside\s+(?:of\s+)?grapper|off[- ]platform))\b/i;

export function assertMarketplaceCommunication(...values: (string | undefined)[]): void {
  for (const value of values) {
    if (typeof value !== 'string' || !value) continue;
    const text = value.normalize('NFKC').replace(/[\u200B-\u200D\u2060\uFEFF]/gu, '');
    const prose = text.replace(/https?:\/\/[^\s"'<>]+/gi, ' ');
    if (
      contactLink.test(text) ||
      emailAddress.test(prose) ||
      phoneOrAccountNumber.test(prose) ||
      contactRequest.test(prose) ||
      outsidePayment.test(prose)
    ) {
      throw new BadRequestException(
        'Keep messages and payments on Grapper. Remove personal contact details or requests to use another service.',
      );
    }
  }
}
