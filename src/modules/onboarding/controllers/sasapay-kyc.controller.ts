import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import { Request, Response } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiConsumes,
  ApiBody,
  ApiExcludeEndpoint,
} from '@nestjs/swagger';
import { AuthGuard } from '../../../core/auth/auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../core/auth/current-user.decorator';
import { SasaPayKycService, UploadedKycFile } from '../services/sasapay-kyc.service';

@ApiTags('KYC')
@ApiSecurity('API-Key')
@Controller('api/v2/customers/kyc')
@UseGuards(AuthGuard)
export class SasaPayKycController {
  constructor(private readonly sasaPayKyc: SasaPayKycService) {}

  @Get('requirements')
  @ApiOperation({
    summary: 'Get all document requirements (Secondary KYC)',
    description: `
Returns all available secondary KYC document types and requirements for customers whose initial KYC was rejected for SasaPay KYC fitness.

**Use this to**
- Show customer which document types they can submit
- Display requirements for each document type
- Build document selection UI

**Document Types**
- \`national_id\` - Kenya National ID Card
- \`passport\` - International Passport
- \`alien_id\` - Alien Registration Card

**Required images**
- National ID: document_front, document_back, selfie
- Passport: document_front (photo/data page), selfie
- Alien ID: document_front, selfie

**Accepted Formats** JPEG, PNG, WebP  
**Max File Size** 20MB per image
    `,
  })
  @ApiResponse({
    status: 200,
    description: 'List of all document types with requirements',
    schema: {
      example: {
        success: true,
        data: [
          {
            documentType: 'national_id',
            policyVersion: 1,
            requiredDocuments: ['document_front', 'document_back', 'selfie'],
            acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
            maxFileSizeBytes: 20971520
          },
          {
            documentType: 'passport',
            policyVersion: 1,
            requiredDocuments: ['document_front', 'selfie'],
            acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
            maxFileSizeBytes: 20971520
          },
          {
            documentType: 'alien_id',
            policyVersion: 1,
            requiredDocuments: ['document_front', 'selfie'],
            acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
            maxFileSizeBytes: 20971520
          }
        ]
      }
    }
  })
  @ApiResponse({ status: 401, description: 'Unauthorized - Invalid or expired JWT token' })
  @ApiResponse({ status: 403, description: 'Forbidden - SasaPay KYC feature is disabled' })
  @ApiResponse({ status: 429, description: 'Too Many Requests - Rate limit exceeded' })
  async getRequirements(@CurrentUser() user: AuthenticatedUser) {
    return {
      success: true,
      data: await this.sasaPayKyc.getAllDocumentRequirements(),
    };
  }

  @Get(['submissions/status', 'submissions/current'])
  @ApiExcludeEndpoint()
  @ApiOperation({
    summary: 'Get current KYC submission status',
    description: `
Returns the customer's current KYC status with prioritized data.
Available at both \`GET /api/v2/customers/kyc/submissions/current\` and the legacy \`GET /api/v2/customers/kyc/submissions/status\`.

**KYC Source Priority** (highest to lowest)
1. \`sasapay_kyc\` - SasaPay KYC submission (if exists)
2. \`wallet_kyc\` - Wallet KYC from secondary verification
3. \`primary_kyc\` - Initial onboarding KYC from ASTPP

**Use this to**
- Check if customer needs to submit KYC
- Show which documents are still required
- Display current submission status
- Show uploaded document previews

**Submission Status Values**
- \`awaiting_documents\` - Waiting for customer to upload documents
- \`submitted_for_review\` - All docs uploaded, pending admin review
- \`approved_for_psp\` - Admin approved, ready to send to SasaPay
- \`rejected\` - Admin rejected the submission
- \`psp_approved\` - SasaPay approved the KYC
- \`psp_rejected\` - SasaPay rejected the KYC

**Image URLs** Full URLs ready to display in app
    `,
  })
  @ApiResponse({
    status: 200,
    description: 'Current KYC status with documents',
    schema: {
      example: {
        success: true,
        data: {
          kycSource: 'sasapay_kyc',
          customer: {
            id: 6516,
            astppId: 31553
          },
          application: {
            id: 4652,
            kycStatus: 'kyc_submitted'
          },
          status: 'submitted_for_review',
          documentType: 'NATIONAL_ID',
          documents: [
            {
              type: 'document_front',
              url: 'https://api.ambiapay.com/uploads/images/4652/abc123.jpg'
            },
            {
              type: 'document_back',
              url: 'https://api.ambiapay.com/uploads/images/4652/def456.jpg'
            },
            {
              type: 'selfie',
              url: 'https://api.ambiapay.com/uploads/images/4652/ghi789.jpg'
            }
          ],
          submittedAt: '2026-10-05T12:00:00Z',
          reviewedAt: null
        }
      }
    }
  })
  @ApiResponse({ status: 401, description: 'Unauthorized - Invalid or expired JWT token' })
  @ApiResponse({ status: 404, description: 'Not Found - No KYC submission found for customer' })
  async getCurrentSubmission(@CurrentUser() user: AuthenticatedUser) {
    return {
      success: true,
      data: await this.sasaPayKyc.getAllKycStatus(user.id),
    };
  }

  @Post('submissions/images')
  @ApiOperation({
    summary: 'Upload KYC document images (Secondary KYC)',
    description: `
Upload secondary KYC images for review.

**Payload**
- Send \`multipart/form-data\`.
- Send \`document_type\` as \`national_id\`, \`passport\`, or \`alien_id\`.
- National ID: send \`document_front\`, \`document_back\`, and \`selfie\`.
- Passport or Alien ID: send \`document_front\` and \`selfie\`.
- Maximum 3 files, 20 MB per file.
- Accepted formats: JPEG, PNG, and WebP.
- \`documentType\` and \`type\` are compatibility aliases.

**Upload Flow**
1. Get requirements from \`GET /api/v2/customers/kyc/requirements\`
2. Upload the required fields for the selected document type.
3. A partial upload remains awaiting additional documents.
4. Uploading all required documents submits the KYC for review.

Approved or active processing submissions do not accept new images.
    `,
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    description: 'KYC document images (document_front, document_back, selfie)',
    schema: {
      type: 'object',
      required: ['document_type'],
      properties: {
        document_type: {
          type: 'string',
          enum: ['national_id', 'passport', 'alien_id'],
          description: 'Canonical identity document type.',
        },
        documentType: {
          type: 'string',
          enum: ['national_id', 'passport', 'alien_id'],
          description: 'Compatibility alias for document_type.',
        },
        type: {
          type: 'string',
          enum: ['national_id', 'passport', 'alien_id'],
          description: 'Compatibility alias for document_type.',
        },
        document_front: {
          type: 'string',
          format: 'binary',
          description: 'Front/data page of national ID, passport, or alien ID (JPEG, PNG, or WebP, max 20MB)'
        },
        document_back: {
          type: 'string',
          format: 'binary',
          description: 'Back of national ID only (JPEG, PNG, or WebP, max 20MB)'
        },
        selfie: {
          type: 'string',
          format: 'binary',
          description: 'Passport photo/selfie (JPEG, PNG, or WebP, max 20MB)'
        }
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'Images uploaded successfully; partial uploads remain awaiting documents, while complete uploads are submitted for review',
    schema: {
      example: {
        success: true,
        data: {
          uploadedDocuments: ['document_front'],
          submission: {
            submissionId: 12345,
            status: 'awaiting_documents',
            policyVersion: 1,
            requiredDocuments: ['document_back', 'selfie'],
            reason: null,
            customerSubmittedAt: '2026-10-05T12:00:00Z',
            createdAt: '2026-10-05T11:00:00Z',
            updatedAt: '2026-10-05T12:00:00Z'
          }
        }
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'Complete upload submitted for review',
    schema: {
      example: {
        success: true,
        data: {
          uploadedDocuments: ['document_front', 'document_back', 'selfie'],
          submission: {
            submissionId: 12345,
            status: 'submitted_for_review',
            policyVersion: 1,
            requiredDocuments: [],
            reason: null,
            customerSubmittedAt: '2026-10-05T12:00:00Z',
            createdAt: '2026-10-05T11:00:00Z',
            updatedAt: '2026-10-05T12:00:00Z'
          }
        }
      }
    }
  })
  @ApiResponse({
    status: 400,
    description: 'Bad Request - Missing or invalid document type, unsupported field, file size, or image type',
    schema: {
      example: {
        success: false,
        message: 'A valid SasaPay documentType is required.',
        code: 'UNSUPPORTED_DOCUMENT_TYPE',
        errors: [],
        acceptedDocumentTypes: ['national_id', 'passport', 'alien_id']
      }
    }
  })
  @ApiResponse({
    status: 401,
    description: 'Unauthorized - Invalid or expired JWT token'
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - SasaPay KYC feature is disabled',
    schema: {
      example: {
        success: false,
        message: 'SasaPay KYC submissions are not enabled.',
        code: 'FORBIDDEN'
      }
    }
  })
  @ApiResponse({
    status: 404,
    description: 'Not Found - No active KYC submission awaiting documents',
    schema: {
      example: {
        success: false,
        message: 'No active KYC submission awaiting documents was found.',
        code: 'NOT_FOUND'
      }
    }
  })
  @ApiResponse({
    status: 409,
    description: 'Conflict - Already approved',
    schema: {
      example: {
        success: false,
        code: 'KYC_ALREADY_APPROVED',
        message: 'Your KYC application is already approved. New document images cannot be submitted.',
        errors: ['No new KYC document images can be submitted after approval.']
      }
    }
  })
  @ApiResponse({
    status: 409,
    description: 'Conflict - Submission is already processing or awaiting verification',
    schema: {
      example: {
        success: false,
        code: 'KYC_SUBMISSION_STATE_LOCKED',
        message: 'Your KYC documents are currently being processed. Document changes are not allowed.',
        errors: ['Current KYC submission status: processing_psp_upload']
      }
    }
  })
  @ApiResponse({
    status: 200,
    description: 'Images uploaded successfully',
    schema: {
      example: {
        success: true,
        data: {
          uploadedDocuments: ['document_front'],
          submission: {
            submissionId: 12345,
            status: 'awaiting_documents',
            policyVersion: 1,
            requiredDocuments: ['document_back', 'selfie'],
            reason: null,
            customerSubmittedAt: '2026-10-05T12:00:00Z',
            createdAt: '2026-10-05T11:00:00Z',
            updatedAt: '2026-10-05T12:00:00Z'
          }
        }
      }
    }
  })
  @ApiResponse({
    status: 201,
    description: 'Document image was already uploaded - idempotent success',
    schema: {
      example: {
        success: true,
        code: 'KYC_IMAGE_ALREADY_UPLOADED',
        message: 'This image has already been uploaded.',
        errors: [],
        data: {
          uploadedDocuments: [],
          submission: {
            submissionId: 12345,
            status: 'awaiting_documents',
            policyVersion: 1,
            requiredDocuments: [],
            reason: null,
            customerSubmittedAt: '2026-10-05T12:00:00Z',
            createdAt: '2026-10-05T11:00:00Z',
            updatedAt: '2026-10-05T12:00:00Z'
          }
        }
      }
    }
  })
  @ApiResponse({
    status: 409,
    description: 'Conflict - Document type cannot change after images were submitted',
    schema: {
      example: {
        success: false,
        message: 'Images have already been submitted. The document type cannot be changed.',
        code: 'KYC_DOCUMENT_TYPE_ALREADY_PARTIAL',
        errors: []
      }
    }
  })
  @ApiResponse({
    status: 413,
    description: 'Payload Too Large - File size exceeds 20MB limit'
  })
  @UseInterceptors(AnyFilesInterceptor({
    limits: {
      files: 3,
      fileSize: 20 * 1024 * 1024,
    },
  }))
  @HttpCode(HttpStatus.OK)
  async uploadImages(
    @CurrentUser() user: AuthenticatedUser,
    @Req() request: Request,
    @UploadedFiles() files: UploadedKycFile[],
    @Res({ passthrough: true }) response: Response,
  ) {
    const payload = (request.body || {}) as Record<string, unknown>;
    const documentType =
      typeof payload.document_type === 'string' ? payload.document_type
      : typeof payload.documentType === 'string' ? payload.documentType
      : typeof payload.type === 'string' ? payload.type
      : undefined;
    const data = await this.sasaPayKyc.uploadImages(
      user.id,
      documentType,
      files || [],
    );
    if (data.code === 'KYC_IMAGE_ALREADY_UPLOADED') {
      response.status(HttpStatus.CREATED);
      return {
        success: true,
        code: data.code,
        message: data.message,
        errors: data.errors,
        data: {
          uploadedDocuments: data.uploadedDocuments,
          submission: data.submission,
        },
      };
    }
    return { success: true, data };
  }
}