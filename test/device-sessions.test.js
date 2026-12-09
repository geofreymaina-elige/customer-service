'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { DeviceGatekeeperService } = require('../dist/src/modules/devices/services/device-gatekeeper.service.js');

test('gets no more than the five most recently created customer device sessions', async () => {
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

  const devices = await service.getCustomerDevices(42);

  assert.deepEqual(devices, expectedDevices);
  assert.deepEqual(queryDetails.params, [42]);
  assert.match(queryDetails.sql, /ORDER BY created_at DESC\s+LIMIT 5/);
});
