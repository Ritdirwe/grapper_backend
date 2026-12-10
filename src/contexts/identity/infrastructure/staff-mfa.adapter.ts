import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

/** RFC4226 dynamic truncation + RFC6238 SHA1/30s, verified against RFC vectors. */
@Injectable()
export class StaffMfaAdapter {
  code(secret: Buffer, seconds = Date.now() / 1000, digits = 6): string {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
    const digest = createHmac('sha1', secret).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    return ((digest.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).toString().padStart(digits, '0');
  }

  verify(secret: Buffer, value: string, after = -1, seconds = Date.now() / 1000): number | null {
    if (!/^\d{6}$/.test(value)) return null;
    const current = Math.floor(seconds / 30);
    for (const counter of [current - 1, current, current + 1]) {
      if (counter > after && timingSafeEqual(Buffer.from(this.code(secret, counter * 30)), Buffer.from(value))) return counter;
    }
    return null;
  }

  key(raw: string | undefined): Buffer {
    if (!raw || !/^[a-fA-F0-9]{64}$/.test(raw)) {
      throw new ServiceUnavailableException('Staff MFA encryption is not configured');
    }
    return Buffer.from(raw, 'hex');
  }

  encrypt(secret: Buffer, key: Buffer, userId: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`staff-mfa:v1:${userId}`));
    const body = Buffer.concat([cipher.update(secret), cipher.final()]);
    return ['v1', iv.toString('hex'), cipher.getAuthTag().toString('hex'), body.toString('hex')].join(':');
  }

  decrypt(value: string, key: Buffer, userId: string): Buffer {
    const [version, iv, tag, body] = value.split(':');
    if (version !== 'v1') throw new Error('Unsupported MFA envelope');
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
    cipher.setAAD(Buffer.from(`staff-mfa:v1:${userId}`));
    cipher.setAuthTag(Buffer.from(tag, 'hex'));
    return Buffer.concat([cipher.update(Buffer.from(body, 'hex')), cipher.final()]);
  }

  hash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  base32(secret: Buffer): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = 0, accumulator = 0, result = '';
    for (const byte of secret) {
      accumulator = (accumulator << 8) | byte;
      bits += 8;
      while (bits >= 5) { bits -= 5; result += alphabet[(accumulator >>> bits) & 31]; }
    }
    if (bits) result += alphabet[(accumulator << (5 - bits)) & 31];
    return result;
  }
}
