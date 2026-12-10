import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  BadRequestException,
  HttpCode,
  HttpStatus,
  Query,
  UseGuards,
  Req,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { StorageService } from '../application/services/storage.service';
import { ApiTags, ApiOperation, ApiConsumes, ApiBody, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { JwtAuthGuard } from '@common/guards/jwt-auth.guard';

@ApiTags('Storage')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('storage')
export class StorageController {
  constructor(private readonly storageService: StorageService) {}

  @Post('upload')
  @ApiOperation({ summary: 'Upload a file' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['post-image', 'profile-avatar', 'verification-document'] },
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  async uploadFile(@Req() req: any) {
    let buffer: Buffer | null = null;
    let mimetype = 'application/octet-stream';
    let scope = this.fieldValue(req.body?.scope);

    // 1. Try to extract from attached body fields (fastify multipart option: attachFieldsToBody)
    if (req.body) {
      const bodyFile = Array.isArray(req.body.file) ? req.body.file[0] : req.body.file;
      if (bodyFile?.toBuffer) {
        buffer = await bodyFile.toBuffer();
        mimetype = bodyFile.mimetype || mimetype;
      } else if (Buffer.isBuffer(bodyFile)) {
        buffer = bodyFile;
      }
    }

    try {
      // 2. Try to extract from req.file()
      if (!buffer && typeof req.file === 'function') {
        const data = await req.file();
        if (data) {
          buffer = await data.toBuffer();
            mimetype = data.mimetype || mimetype;
        }
      }

      // 3. Try to extract from req.parts()
      if (!buffer && typeof req.parts === 'function') {
        const parts = req.parts();
        for await (const part of parts) {
          if (part.type === 'file' && !buffer) {
            buffer = await part.toBuffer();
            mimetype = part.mimetype || mimetype;
          } else if (part.type === 'field' && part.fieldname === 'scope') {
            scope = String(part.value);
          }
        }
      }
    } catch (err) {
      // Ignore errors if the stream was already consumed
    }

    if (!buffer) {
      throw new BadRequestException('No file uploaded');
    }

    const userId = this.userId(req);
    const extension = this.allowedExtension(scope, mimetype);
    const key = `users/${userId}/${scope}/${randomUUID()}.${extension}`;
    const url = await this.storageService.uploadFile(buffer, key, mimetype);
    return { url, key };
  }

  @Put('update')
  @ApiOperation({ summary: 'Update an existing file at a path' })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['key', 'file'],
      properties: {
        key: {
          type: 'string',
          example: 'uploads/avatar-123.png',
        },
        file: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  async updateFile(@Req() req: any) {
    let key = this.fieldValue(req.body?.key);
    let buffer: Buffer | null = null;
    let mimetype = 'application/octet-stream';

    // 1. Try body fields (fastify attachFieldsToBody)
    if (req.body) {
      const bodyFile = Array.isArray(req.body.file) ? req.body.file[0] : req.body.file;
      if (bodyFile?.toBuffer) {
        buffer = await bodyFile.toBuffer();
        mimetype = bodyFile.mimetype || mimetype;
      } else if (Buffer.isBuffer(bodyFile)) {
        buffer = bodyFile;
      }
    }

    // 2. Try falling back to parts (handles standard multipart streams without global attachFieldsToBody)
    try {
      if ((!buffer || !key) && typeof req.parts === 'function') {
        const parts = req.parts();
        for await (const part of parts) {
          if (part.type === 'file' && part.fieldname === 'file') {
            buffer = await part.toBuffer();
            mimetype = part.mimetype || mimetype;
          } else if (part.type === 'field' && part.fieldname === 'key') {
            key = String(part.value);
          }
        }
      }
    } catch (err) {
      // Ignore if stream consumed
    }

    if (!key) {
      throw new BadRequestException('Storage key is required');
    }

    if (!buffer) {
      throw new BadRequestException('No file uploaded');
    }

    this.assertOwnerKey(key, this.userId(req));
    this.allowedExtensionFromKey(key, mimetype);
    const url = await this.storageService.updateFile(buffer, key, mimetype);

    return { url, key };
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete an owned file by storage key' })
  @ApiQuery({ name: 'key', required: true, type: String })
  async deleteFile(@Req() req: any, @Query('key') key?: string): Promise<void> {
    if (!key) {
      throw new BadRequestException('Storage key is required');
    }

    this.assertOwnerKey(key, this.userId(req));
    await this.storageService.deleteFile(key);
  }

  @Get('url')
  @ApiOperation({ summary: 'Get signed/public URL for an owned storage key' })
  @ApiQuery({ name: 'key', required: true, type: String })
  async getFileUrl(@Req() req: any, @Query('key') key?: string) {
    if (!key) {
      throw new BadRequestException('Storage key is required');
    }

    this.assertOwnerKey(key, this.userId(req));
    const url = await this.storageService.getUrl(key);
    return { key, url };
  }

  private userId(req: any): string {
    const userId = req.user?.id || req.user?.sub;
    if (!userId) throw new BadRequestException('Authenticated user is required');
    return String(userId);
  }

  private fieldValue(value: any): string | undefined {
    const raw = Array.isArray(value) ? value[0] : value;
    return typeof raw === 'string' ? raw : raw?.value;
  }

  private assertOwnerKey(key: string, userId: string): void {
    if (!key.startsWith(`users/${userId}/`)) {
      throw new BadRequestException('Storage key is not owned by this user');
    }
  }

  private allowedExtension(scope: string | undefined, mimeType: string): string {
    const allowed = {
      'post-image': { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
      'profile-avatar': { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' },
      'verification-document': { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' },
    } as const;
    const extension = scope && allowed[scope as keyof typeof allowed]?.[mimeType as never];
    if (!extension) throw new BadRequestException('Unsupported file type for upload scope');
    return extension;
  }

  private allowedExtensionFromKey(key: string, mimeType: string): void {
    const scope = key.split('/')[2];
    const extension = this.allowedExtension(scope, mimeType);
    if (!key.endsWith(`.${extension}`)) throw new BadRequestException('File type does not match storage key');
  }
}
