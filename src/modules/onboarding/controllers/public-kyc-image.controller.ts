import {
  Controller,
  Get,
  Param,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Response } from 'express';
import { Public } from '../../../core/auth/public.decorator';
import { PublicKycImageService } from '../services/public-kyc-image.service';

@Controller('api/v2/public/kyc/images')
export class PublicKycImageController {
  constructor(private readonly imageService: PublicKycImageService) {}

  @Get(':filename')
  @Public()
  @ApiExcludeEndpoint()
  async getImage(
    @Param('filename') filename: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    const image = await this.imageService.getImage(filename);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('Content-Disposition', `inline; filename="${image.filename}"`);
    return new StreamableFile(image.stream, { type: image.mimeType });
  }
}
