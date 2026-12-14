import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { DatabaseService } from '../../../core/database/database.service';
import { SecureJwtService } from '../../../core/auth/jwt.service';
import { MessageService } from '../../../core/messages/message.service';
import { EventService } from '../../../core/events/event.service';
import { EventType } from '../../../core/events/event-type.enum';
import { DeviceMetadataDto } from '../dto/device.dto';
import { DeviceConflictException } from '../../../core/errors/app.exception';

@Injectable()
export class DeviceGatekeeperService {
  constructor(
    private readonly db: DatabaseService,
    private readonly jwtService: SecureJwtService,
    private readonly messages: MessageService,
    private readonly events: EventService,
  ) {}

  /**
   * Register or verify device for a customer, strictly enforcing single active device rule.
   * ALWAYS revokes all other devices when a new device logs in successfully.
   * Only one device can be active at a time per customer.
   */
  async registerOrVerifyDevice(
    customerId: number,
    deviceData: DeviceMetadataDto,
    ipAddress: string = '127.0.0.1'
  ): Promise<{
    sessionId: string;
    deviceHash: string;
    isNewDevice: boolean;
  }> {
    const deviceHash = this.jwtService.hashDevice(
      deviceData.device_identifier,
      deviceData.device_model,
      deviceData.mobile_type
    );

    // Check for currently active device
    const activeDevice = await this.db.queryOne(
      `SELECT id, uuid, device_uuid_hash FROM customer_devices WHERE customer_id = $1 AND status = 'active'`,
      [customerId]
    );

    if (activeDevice) {
      // Case 1: Same device -> update activity timestamp
      if (activeDevice.device_uuid_hash === deviceHash) {
        await this.db.query(
          `UPDATE customer_devices
           SET last_active_at = NOW(), ip_address = $1, app_version = $2,
               callkit_token = $3, apns_token = $4, fcm_token = $5, updated_at = NOW()
           WHERE id = $6`,
          [
            ipAddress,
            deviceData.app_version,
            deviceData.callkit_token || null,
            deviceData.apns_token || null,
            deviceData.fcm_token || null,
            activeDevice.id,
          ]
        );

        return {
          sessionId: activeDevice.uuid,
          deviceHash,
          isNewDevice: false,
        };
      }

      // Case 2: Different device -> Automatically revoke all other devices
      await this.db.query(
        `UPDATE customer_devices 
         SET status = 'revoked', revoked_at = NOW(), updated_at = NOW() 
         WHERE customer_id = $1 AND status = 'active'`,
        [customerId]
      );

      // Log the automatic revocation
      await this.db.query(
        `INSERT INTO customer_activity_logs (customer_id, event_type, actor_type, actor_id, details)
         VALUES ($1, 'DEVICE_AUTO_REVOKED', 'SYSTEM', 'DEVICE_GATEKEEPER', $2::jsonb)`,
        [customerId, JSON.stringify({ reason: 'New device login', previousDeviceHash: activeDevice.device_uuid_hash })]
      );
    }

    // Insert new active device
    const newDevice = await this.db.queryOne(
      `INSERT INTO customer_devices (
        customer_id, device_uuid_hash, device_identifier, device_model,
        device_os, mobile_type, app_version, callkit_token, apns_token, fcm_token,
        status, ip_address, last_active_at, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, NOW(), NOW(), NOW())
      RETURNING id, uuid`,
      [
        customerId,
        deviceHash,
        deviceData.device_identifier,
        deviceData.device_model,
        deviceData.device_os,
        deviceData.mobile_type,
        deviceData.app_version,
        deviceData.callkit_token || null,
        deviceData.apns_token || null,
        deviceData.fcm_token || null,
        ipAddress,
      ]
    );

    // Record activity log
    await this.db.query(
      `INSERT INTO customer_activity_logs (customer_id, event_type, actor_type, actor_id, details, ip_address)
       VALUES ($1, 'DEVICE_REGISTERED', 'CUSTOMER', $2, $3::jsonb, $4)`,
      [
        customerId,
        String(customerId),
        JSON.stringify({
          deviceModel: deviceData.device_model,
          mobileType: deviceData.mobile_type,
          appVersion: deviceData.app_version,
        }),
        ipAddress,
      ]
    );

    await this.events.publish(EventType.CustomerDeviceRegistered, 'CustomerDevice', String(customerId), {
      customerId,
      sessionId: newDevice.uuid,
      deviceModel: deviceData.device_model,
    });

    return {
      sessionId: newDevice.uuid,
      deviceHash,
      isNewDevice: true,
    };
  }

  /**
   * Revoke a specific device session
   */
  async revokeDevice(customerId: number, sessionId: string) {
    const device = await this.db.queryOne(
      `SELECT id, uuid, status FROM customer_devices WHERE customer_id = $1 AND uuid::text = $2`,
      [customerId, sessionId]
    );

    if (!device) {
      throw new NotFoundException(this.messages.get('common.notFound'));
    }

    await this.db.query(
      `UPDATE customer_devices SET status = 'revoked', revoked_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [device.id]
    );

    // Record activity log
    await this.db.query(
      `INSERT INTO customer_activity_logs (customer_id, event_type, actor_type, actor_id, details)
       VALUES ($1, 'DEVICE_REVOKED', 'CUSTOMER', $2, $3::jsonb)`,
      [customerId, String(customerId), JSON.stringify({ sessionId })]
    );

    await this.events.publish(EventType.CustomerDeviceRevoked, 'CustomerDevice', String(customerId), {
      customerId,
      sessionId,
    });

    return {
      success: true,
      message: this.messages.get('devices.deviceRevoked'),
    };
  }

  /**
   * Record periodic device heartbeat/touch
   */
  async recordHeartbeat(customerId: number, ipAddress: string = '127.0.0.1') {
    await this.db.query(
      `UPDATE customer_devices
       SET last_active_at = NOW(), ip_address = $1, updated_at = NOW()
       WHERE customer_id = $2 AND status = 'active'`,
      [ipAddress, customerId]
    );

    return {
      success: true,
      message: this.messages.get('devices.heartbeatSuccess'),
    };
  }

  async getActiveCustomerDevicesByAstppId(astppId: string) {
    const devices = await this.db.query(
      `SELECT cd.uuid, cd.device_identifier, cd.device_model, cd.device_os, cd.mobile_type, cd.app_version,
              cd.status, cd.last_active_at, cd.created_at, cd.revoked_at
       FROM customer_devices cd
       JOIN customers c ON c.id = cd.customer_id
       WHERE c.astpp_id = $1
         AND c.deleted_at IS NULL
         AND cd.status = 'active'
       ORDER BY cd.created_at DESC
       LIMIT 5`,
      [astppId]
    );
    return devices.rows;
  }
}
