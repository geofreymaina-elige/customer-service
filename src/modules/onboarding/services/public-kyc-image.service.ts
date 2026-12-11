import { Injectable, NotFoundException } from '@nestjs/common';
import { createReadStream } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { DatabaseService } from '../../../core/database/database.service';

@Injectable()
export class PublicKycImageService {
  private readonly imageRoot = path.resolve(process.cwd(), 'uploads', 'images');

  constructor(private readonly db: DatabaseService) {}

  async getImage(filename: string) {
    if (
      !filename
      || path.basename(filename) !== filename
      || !/^[A-Za-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(filename)
    ) {
      throw new NotFoundException('Image was not found.');
    }

    const submission = await this.db.queryOne(
      `SELECT ca.id AS application_id, cad.images
       FROM customer_applications ca
       JOIN customer_applicant_details cad
         ON cad.customer_application_id = ca.id
        AND cad.application_type = 'sasapay_kyc'
       WHERE EXISTS (
         SELECT 1
         FROM jsonb_array_elements(COALESCE(cad.images, '[]'::jsonb)) AS image(value)
         WHERE image.value->>'filename' = $1
       )
       LIMIT 1`,
      [filename],
    );
    if (!submission) {
      throw new NotFoundException('Image was not found.');
    }

    const images = Array.isArray(submission.images) ? submission.images : [];
    const image = images.find((item) => item.filename === filename);
    const mimeType = typeof image?.mime_type === 'string'
      ? image.mime_type
      : null;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
      throw new NotFoundException('Image was not found.');
    }

    const applicationDirectory = path.resolve(this.imageRoot, String(submission.application_id));
    if (!applicationDirectory.startsWith(`${this.imageRoot}${path.sep}`)) {
      throw new NotFoundException('Image was not found.');
    }

    const filePath = path.resolve(applicationDirectory, filename);
    if (path.dirname(filePath) !== applicationDirectory) {
      throw new NotFoundException('Image was not found.');
    }

    try {
      const stat = await fs.stat(filePath);
      if (!stat.isFile()) {
        throw new NotFoundException('Image was not found.');
      }
    } catch {
      throw new NotFoundException('Image was not found.');
    }

    return {
      stream: createReadStream(filePath),
      mimeType,
      filename,
    };
  }
}
