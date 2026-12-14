import { Controller, Get, Delete, Body, Query, UseGuards, HttpCode, HttpStatus } from '@nestjs/common';
import {
  ApiExcludeEndpoint,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiSecurity,
  ApiTags,
} from '@nestjs/swagger';
import { DeviceGatekeeperService } from '../services/device-gatekeeper.service';
import { RevokeDeviceDto } from '../dto/device.dto';
import { MessageService } from '../../../core/messages/message.service';
import { AuthGuard } from '../../../core/auth/auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../core/auth/current-user.decorator';
import { AstppTokenGuard } from '../../../core/auth/astpp-token.guard';

@ApiTags('Device and Logout Management')
@Controller('')
export class DeviceController {
  constructor(
    private readonly deviceGatekeeper: DeviceGatekeeperService,
    private readonly messages: MessageService,
  ) {}

  @Get('api/v2/customers/me/sessions')
  @UseGuards(AstppTokenGuard)
  @ApiSecurity('API-Key')
  @ApiSecurity('ASTPP-Token')
  @ApiQuery({
    name: 'astppId',
    required: true,
    type: 'string',
    description: 'ASTPP account ID belonging to the customer whose active device session is requested.',
    example: '104693',
  })
  @ApiOperation({
    summary: 'List the customer’s device sessions',
    description: 'Requires the API key and a valid X-Astpp-Token bound to astppId, matching the onboarding-status authentication. Returns only active device sessions.',
  })
  @ApiResponse({
    status: 200,
    description: 'Device sessions retrieved successfully.',
    schema: {
      example: {
        success: true,
        data: {
          devices: [
            {
              uuid: 'b286d010-8e02-4e3a-aa23-993354f1a2ca',
              device_identifier: 'SAM-S23-DEVICE-UUID-10492',
              device_model: 'Samsung Galaxy S23',
              device_os: 'Android 14',
              mobile_type: 'android',
              app_version: '2.4.1',
              status: 'active',
              last_active_at: '2026-11-12T12:00:00.000Z',
              created_at: '2026-11-01T10:00:00.000Z',
              revoked_at: null,
            },
          ],
          total: 1,
        },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'Missing or invalid ASTPP token.' })
  @ApiResponse({ status: 401, description: 'Missing or invalid API key.' })
  async getSessions(@Query('astppId') astppId: string) {
    const devices = await this.deviceGatekeeper.getActiveCustomerDevicesByAstppId(astppId);
    return {
      success: true,
      data: {
        devices,
        total: devices.length,
      },
    };
  }

  @Delete('api/v2/customers/me/sessions')
  @UseGuards(AuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  async revokeDevice(@CurrentUser() user: AuthenticatedUser, @Body() dto: RevokeDeviceDto) {
    return this.deviceGatekeeper.revokeDevice(user.id, dto.sessionId);
  }
}
