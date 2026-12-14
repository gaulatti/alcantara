import { callerTeam } from '../tenancy/caller-team';
import type { MultipartFile } from '@fastify/multipart';
import { BadRequestException, Controller, Post, Req } from '@nestjs/common';
import { UploadsService } from './uploads.service';
import { ALCANTARA_PERMISSIONS } from '../auth/permissions';
import { RequirePermission } from '../auth/require-permission.decorator';

type MultipartRequest = {
  file: () => Promise<MultipartFile | undefined>;
};

@Controller('uploads')
@RequirePermission(ALCANTARA_PERMISSIONS.upload.create)
export class UploadsController {
  constructor(private readonly uploadsService: UploadsService) {}

  @Post('instant')
  async uploadInstant(@Req() req: any) {
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({
      kind: 'instant',
      ...file,
    });
  }

  @Post('background')
  async uploadBackground(@Req() req: any) {
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({
      kind: 'background',
      ...file,
    });
  }

  @Post('artwork')
  async uploadArtwork(@Req() req: any) {
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({
      kind: 'artwork',
      ...file,
    });
  }

  @Post('song')
  async uploadSong(@Req() req: any) {
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({
      kind: 'song',
      ...file,
    });
  }

  @Post('clip')
  async uploadClip(@Req() req: any) {
    const teamId = callerTeam(req);
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({ kind: 'clip', teamId, ...file });
  }

  @Post('stinger')
  async uploadStinger(@Req() req: any) {
    const file = await this.readSingleFile(req);
    return this.uploadsService.upload({
      kind: 'stinger',
      ...file,
    });
  }

  private async readSingleFile(req: any): Promise<{
    buffer: Buffer;
    mimeType: string;
    originalFilename: string;
  }> {
    const multipartReq = req as MultipartRequest;
    if (typeof multipartReq.file !== 'function') {
      throw new BadRequestException('Multipart uploads are not enabled');
    }

    const file = await multipartReq.file();
    if (!file) {
      throw new BadRequestException('file is required');
    }

    const buffer = await file.toBuffer();
    if (!buffer.length) {
      throw new BadRequestException('Uploaded file is empty');
    }

    return {
      buffer,
      mimeType: file.mimetype || '',
      originalFilename: file.filename || 'upload',
    };
  }
}
