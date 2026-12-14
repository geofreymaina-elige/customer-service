'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DeviceGatekeeperService } = require('../dist/src/modules/devices/services/device-gatekeeper.service.js');

test('gets only active device sessions for the supplied ASTPP account', async () => {
  let queryDetails;
  const expectedDevices = [{ uuid: 'session-1' }];
  const service = new DeviceGatekeeperService(
    {
      query: async (sql, params) => {
        queryDetails = { sql, params };
        return { rows: expectedDevices };
      },
    },
    {},
    {},
    {},
  );

  const devices = await service.getActiveCustomerDevicesByAstppId('104693');

  assert.deepEqual(devices, expectedDevices);
  assert.deepEqual(queryDetails.params, ['104693']);
  assert.match(queryDetails.sql, /c\.astpp_id = \$1/);
  assert.match(queryDetails.sql, /c\.deleted_at IS NULL/);
  assert.match(queryDetails.sql, /cd\.status = 'active'/);
  assert.match(queryDetails.sql, /ORDER BY cd\.created_at DESC\s+LIMIT 5/);
});

test('GET sessions endpoint uses ASTPP-token auth and passes astppId to the service', async () => {
  const { GUARDS_METADATA } = require('@nestjs/common/constants');
  const { AstppTokenGuard } = require('../dist/src/core/auth/astpp-token.guard.js');
  const { DeviceController } = require('../dist/src/modules/devices/controllers/device.controller.js');
  let receivedAstppId;
  const controller = Object.create(DeviceController.prototype);
  controller.deviceGatekeeper = {
    getActiveCustomerDevicesByAstppId: async (astppId) => {
      receivedAstppId = astppId;
      return [{ uuid: 'session-active' }];
    },
  };

  const result = await controller.getSessions('104693');

  assert.deepEqual(
    Reflect.getMetadata(GUARDS_METADATA, DeviceController.prototype.getSessions),
    [AstppTokenGuard],
  );
  assert.equal(receivedAstppId, '104693');
  assert.deepEqual(result, {
    success: true,
    data: {
      devices: [{ uuid: 'session-active' }],
      total: 1,
    },
  });
});
