/**
 * The HomeKit side, against HAP-NodeJS itself, so the values are the ones
 * HomeKit sees.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';
import type { API, PlatformAccessory } from 'homebridge';

import { NasAccessory } from '../src/accessory.ts';
import { DsmClient } from '../src/dsm.ts';
import { NasMonitor } from '../src/monitor.ts';
import { copy, fakeDsm, FIXTURE, nasConfig, testLog, UPS_FIXTURE } from './helpers.ts';

const { Characteristic, Service } = hap;
/** Each time the plugin had Homebridge save an accessory: the accessory, and what its UPS services then showed. */
const saved: { accessory: PlatformAccessory; ups: unknown[] }[] = [];
const api = {
  hap,
  updatePlatformAccessories: (accessories: PlatformAccessory[]) => {
    for (const accessory of accessories) {
      saved.push({
        accessory,
        ups: [
          accessory.getServiceById(hap.Service.ContactSensor, 'ups')?.getCharacteristic(hap.Characteristic.ContactSensorState).value,
          accessory.getServiceById(hap.Service.Battery, 'ups-battery')?.getCharacteristic(hap.Characteristic.BatteryLevel).value,
        ],
      });
    }
  },
} as unknown as API;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

function platformAccessory(): PlatformAccessory {
  const accessory = new hap.Accessory('Diskstation', hap.uuid.generate('diskstation')) as unknown as PlatformAccessory;
  (accessory as { context: object }).context = {};
  return accessory;
}

function setUp(overrides: Parameters<typeof nasConfig>[0] = {}, accessory = platformAccessory()) {
  const dsm = fakeDsm();
  const log = testLog();
  const net = { up: true, woken: 0 };
  const monitor = new NasMonitor(nasConfig(overrides), log, {
    dsm: new DsmClient(nasConfig(overrides), dsm),
    reachable: async () => net.up,
    wake: async () => void net.woken++,
  });
  const handle = new NasAccessory(api, log, accessory, monitor);
  return { dsm, log, net, monitor, accessory, handle };
}

const value = (accessory: PlatformAccessory, type: typeof Service.Switch, subtype: string, characteristic: typeof Characteristic.On) =>
  accessory.getServiceById(type, subtype)?.getCharacteristic(characteristic).value;

test('every accessory is there once DSM listed the drives and volumes', async () => {
  const { accessory, monitor } = setUp();
  await monitor.poll();
  const subtypes = accessory.services.filter((service) => service.subtype).map((service) => `${service.constructor.name}:${service.subtype}`);
  assert.deepEqual(subtypes, [
    'Switch:power',
    'TemperatureSensor:temperature',
    'Fanv2:cpu',
    'Fanv2:memory',
    'LeakSensor:storage',
    'OccupancySensor:update',
    'Switch:restart',
    'TemperatureSensor:disk:nvme1n1',
    'TemperatureSensor:disk:nvme0n1',
    'TemperatureSensor:disk:sata3',
    'TemperatureSensor:disk:sata4',
    'TemperatureSensor:disk:sata1',
    'TemperatureSensor:disk:sata2',
    'HumiditySensor:volume:volume_1',
  ]);
  const disk = accessory.getServiceById(Service.TemperatureSensor, 'disk:sata3')!;
  assert.equal(disk.getCharacteristic(Characteristic.ConfiguredName).value, 'Drive 1');
});

test('an accessory switched off in the settings is not there, and is removed from a cached one', async () => {
  const first = setUp();
  await first.monitor.poll();
  const { accessory } = setUp({ sensors: { ...nasConfig().sensors, cpu: false, disks: false, restart: false } }, first.accessory);
  assert.equal(accessory.getServiceById(Service.Fanv2, 'cpu'), undefined);
  assert.equal(accessory.getServiceById(Service.Switch, 'restart'), undefined);
  assert.equal(accessory.services.filter((service) => service.subtype?.startsWith('disk:')).length, 0);
  assert.ok(accessory.getServiceById(Service.Fanv2, 'memory'));
});

test('the readings reach their characteristics', async () => {
  const { accessory, monitor } = setUp();
  await monitor.poll();
  assert.equal(value(accessory, Service.Switch, 'power', Characteristic.On), true);
  assert.equal(value(accessory, Service.TemperatureSensor, 'temperature', Characteristic.CurrentTemperature), 42);
  assert.equal(value(accessory, Service.TemperatureSensor, 'temperature', Characteristic.StatusActive), true);
  assert.equal(value(accessory, Service.Fanv2, 'cpu', Characteristic.Active), 1);
  assert.equal(value(accessory, Service.Fanv2, 'cpu', Characteristic.RotationSpeed), 12);
  assert.equal(value(accessory, Service.Fanv2, 'memory', Characteristic.RotationSpeed), 14);
  assert.equal(value(accessory, Service.LeakSensor, 'storage', Characteristic.LeakDetected), 0);
  assert.equal(value(accessory, Service.OccupancySensor, 'update', Characteristic.OccupancyDetected), 0);
  assert.equal(value(accessory, Service.TemperatureSensor, 'disk:nvme1n1', Characteristic.CurrentTemperature), 38);
  assert.equal(value(accessory, Service.HumiditySensor, 'volume:volume_1', Characteristic.CurrentRelativeHumidity), 44);
  const info = accessory.getService(Service.AccessoryInformation)!;
  assert.equal(info.getCharacteristic(Characteristic.Model).value, 'DS920+');
  assert.equal(info.getCharacteristic(Characteristic.FirmwareRevision).value, '7.4.1');
});

test('a storage problem sets off the leak sensor, a waiting update the occupancy sensor', async () => {
  const { accessory, monitor, dsm } = setUp();
  const storage = copy(FIXTURE.storage);
  storage.volumes[0].status = 'degraded';
  dsm.data['SYNO.Storage.CGI.Storage.load_info'] = storage;
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: true };
  await monitor.poll();
  assert.equal(value(accessory, Service.LeakSensor, 'storage', Characteristic.LeakDetected), 1);
  assert.equal(value(accessory, Service.OccupancySensor, 'update', Characteristic.OccupancyDetected), 1);
});

test('while it is off: the fans stop, the sensors are inactive and keep their values', async () => {
  const { accessory, monitor, net } = setUp();
  await monitor.poll();
  net.up = false;
  await monitor.poll();
  assert.equal(value(accessory, Service.Switch, 'power', Characteristic.On), false);
  assert.equal(value(accessory, Service.Fanv2, 'cpu', Characteristic.Active), 0);
  assert.equal(value(accessory, Service.TemperatureSensor, 'temperature', Characteristic.StatusActive), false);
  assert.equal(value(accessory, Service.TemperatureSensor, 'temperature', Characteristic.CurrentTemperature), 42);
  assert.equal(value(accessory, Service.HumiditySensor, 'volume:volume_1', Characteristic.StatusActive), false);
});

test('the drives and volumes are kept while it is off, after a restart of Homebridge too', async () => {
  const first = setUp();
  await first.monitor.poll();
  const { accessory, monitor, net } = setUp({}, first.accessory);
  net.up = false;
  await monitor.poll();
  assert.ok(accessory.getServiceById(Service.TemperatureSensor, 'disk:sata1'));
  assert.ok(accessory.getServiceById(Service.HumiditySensor, 'volume:volume_1'));
});

test('the Power switch wakes and shuts down', async () => {
  const { accessory, monitor, net, dsm } = setUp();
  net.up = false;
  await monitor.poll();
  const on = accessory.getServiceById(Service.Switch, 'power')!.getCharacteristic(Characteristic.On);
  await on.handleSetRequest(true);
  assert.equal(net.woken, 1);
  assert.equal(on.value, true);
  net.up = true;
  await monitor.poll();
  await on.handleSetRequest(false);
  assert.ok(dsm.calls.some((call) => call.method === 'shutdown'));
  assert.equal(on.value, false);
});

test('a Power switch that fails says so to HomeKit and goes back', async () => {
  const { accessory, monitor, net, log } = setUp({ mac: undefined });
  net.up = false;
  await monitor.poll();
  const on = accessory.getServiceById(Service.Switch, 'power')!.getCharacteristic(Characteristic.On);
  await assert.rejects(on.handleSetRequest(true));
  assert.match(log.lines.at(-1)!, /error: Diskstation: Diskstation has no MAC address/);
  await wait(1100);
  assert.equal(on.value, false);
});

test('Restart restarts and turns itself off again', async () => {
  const { accessory, monitor, dsm } = setUp();
  await monitor.poll();
  const restart = accessory.getServiceById(Service.Switch, 'restart')!.getCharacteristic(Characteristic.On);
  await restart.handleSetRequest(true);
  assert.ok(dsm.calls.some((call) => call.method === 'reboot'));
  await wait(1100);
  assert.equal(restart.value, false);
});

test('a fan someone tapped goes back to the load', async () => {
  const { accessory, monitor } = setUp();
  await monitor.poll();
  const speed = accessory.getServiceById(Service.Fanv2, 'cpu')!.getCharacteristic(Characteristic.RotationSpeed);
  await speed.handleSetRequest(100);
  await wait(1100);
  assert.equal(speed.value, 12);
});

const UPS = 'SYNO.Core.ExternalDevice.UPS.get';

/** The accessory on a NAS with the recorded UPS, and a way to change what DSM says of it. */
function withUps(overrides: Parameters<typeof nasConfig>[0] = {}, accessory = platformAccessory(), changes: Record<string, unknown> = {}) {
  const set = setUp(overrides, accessory);
  const answer = (next: Record<string, unknown> = {}) => void (set.dsm.data[UPS] = { ...UPS_FIXTURE.get, ...next });
  answer(changes);
  /** Answers *next* and polls. */
  const read = async (next: Record<string, unknown> = {}) => {
    answer(next);
    await set.monitor.poll();
  };
  return { ...set, answer, read };
}

const sensor = (accessory: PlatformAccessory) => accessory.getServiceById(Service.ContactSensor, 'ups');
const battery = (accessory: PlatformAccessory) => accessory.getServiceById(Service.Battery, 'ups-battery');

/** Contact, active, fault and low of the sensor; level, low and charging of the battery. */
function shown(accessory: PlatformAccessory) {
  const contact = sensor(accessory)!;
  const power = battery(accessory)!;
  return [
    contact.getCharacteristic(Characteristic.ContactSensorState).value,
    contact.getCharacteristic(Characteristic.StatusActive).value,
    contact.getCharacteristic(Characteristic.StatusFault).value,
    contact.getCharacteristic(Characteristic.StatusLowBattery).value,
    power.getCharacteristic(Characteristic.BatteryLevel).value,
    power.getCharacteristic(Characteristic.StatusLowBattery).value,
    power.getCharacteristic(Characteristic.ChargingState).value,
  ];
}

/** The accessory as Homebridge brings it back after a restart, from what it saved. */
const restored = (accessory: PlatformAccessory): PlatformAccessory => {
  const saved = hap.Accessory.serialize(accessory as unknown as InstanceType<typeof hap.Accessory>);
  const back = hap.Accessory.deserialize(JSON.parse(JSON.stringify(saved))) as unknown as PlatformAccessory;
  (back as { context: object }).context = structuredClone(accessory.context);
  return back;
};

test('no UPS, or one that does not say what it is doing: no services for it', async () => {
  const none = setUp();
  await none.monitor.poll();
  const unknown = withUps();
  await unknown.read({ status: 'usb_ups_status_unknown' });
  const unplugged = withUps();
  await unplugged.read({ usb_ups_connect: false });
  for (const { accessory } of [none, unknown, unplugged]) {
    assert.equal(sensor(accessory), undefined);
    assert.equal(battery(accessory), undefined);
  }
});

test('each state of the UPS, pushed to HomeKit after its round', async () => {
  const { accessory, read } = withUps();
  await read();
  assert.deepEqual(shown(accessory), [0, true, 0, 0, 100, 0, 0]);
  const contacts: unknown[] = [];
  sensor(accessory)!.getCharacteristic(Characteristic.ContactSensorState).on('change', ({ oldValue, newValue }) => void (oldValue !== newValue && contacts.push(newValue)));
  await read({ status: 'usb_ups_status_battery', charge: 62 });
  assert.deepEqual(shown(accessory), [1, true, 0, 0, 62, 0, 0]);
  await read({ status: 'usb_ups_status_low_batt', charge: 8 });
  assert.deepEqual(shown(accessory), [1, true, 0, 1, 8, 1, 0]);
  await read({ charge: 9 });
  assert.deepEqual(shown(accessory), [0, true, 0, 0, 9, 0, 1]);
  assert.deepEqual(contacts, [1, 0]);
  assert.equal(sensor(accessory)!.getCharacteristic(Characteristic.ConfiguredName).value, 'UPS On Battery');
  assert.equal(battery(accessory)!.getCharacteristic(Characteristic.ConfiguredName).value, 'UPS Battery');
});

test('a UPS first seen on low battery starts that way, never as the defaults', async () => {
  const { accessory, read } = withUps();
  await read({ status: 'usb_ups_status_low_batt', charge: 5 });
  assert.deepEqual(shown(accessory), [1, true, 0, 1, 5, 1, 0]);
});

test('a UPS without a charge gets the sensor only, and keeps a battery once it had one', async () => {
  const { accessory, read } = withUps();
  await read({ charge: -1 });
  assert.ok(sensor(accessory));
  assert.equal(battery(accessory), undefined);
  await read({ charge: 80 });
  assert.equal(battery(accessory)!.getCharacteristic(Characteristic.BatteryLevel).value, 80);
  await read({ charge: -1 });
  assert.equal(battery(accessory)!.getCharacteristic(Characteristic.BatteryLevel).value, 80, 'never written from -1');
});

test('what the UPS does not say keeps the last values, with the sensor inactive and faulted', async () => {
  for (const changes of [{ status: 'usb_ups_status_off' }, { status: 'usb_ups_status_new' }, { usb_ups_connect: false }, { enable: false }]) {
    const { accessory, read } = withUps();
    await read({ status: 'usb_ups_status_battery', charge: 40 });
    await read(changes);
    assert.deepEqual(shown(accessory), [1, false, 1, 0, 40, 0, 0], JSON.stringify(changes));
    await read();
    assert.deepEqual(shown(accessory), [0, true, 0, 0, 100, 0, 0]);
  }
});

test('a failed UPS request or a NAS that is off keeps the last values, inactive but not faulted', async () => {
  const { accessory, read, monitor, dsm, net } = withUps();
  await read({ status: 'usb_ups_status_battery', charge: 40 });
  dsm.errors[UPS] = [117];
  await monitor.poll();
  assert.deepEqual(shown(accessory), [1, false, 0, 0, 40, 0, 0]);
  assert.equal(value(accessory, Service.TemperatureSensor, 'temperature', Characteristic.StatusActive), true);
  await monitor.poll();
  net.up = false;
  await monitor.poll();
  assert.deepEqual(shown(accessory), [1, false, 0, 0, 40, 0, 0]);
});

test('the UPS services, their names and values survive a restart of Homebridge, and are written again', async () => {
  const first = withUps();
  await first.read({ status: 'usb_ups_status_battery', charge: 40 });
  sensor(first.accessory)!.updateCharacteristic(Characteristic.ConfiguredName, 'Power cut');

  const { accessory, read, net, monitor } = withUps({}, restored(first.accessory));
  assert.deepEqual(shown(accessory), [1, false, 0, 0, 40, 0, 0], 'before the first round');
  net.up = false;
  await monitor.poll();
  assert.deepEqual(shown(accessory), [1, false, 0, 0, 40, 0, 0]);
  net.up = true;
  await read();
  assert.deepEqual(shown(accessory), [0, true, 0, 0, 100, 0, 0]);
  await read({ status: 'usb_ups_status_battery', charge: 90 });
  assert.deepEqual(shown(accessory), [1, true, 0, 0, 90, 0, 0]);
  assert.equal(sensor(accessory)!.getCharacteristic(Characteristic.ConfiguredName).value, 'Power cut');
});

test('after a restart with the UPS unplugged or gone, its services stay, faulted', async () => {
  for (const changes of [{ usb_ups_connect: false }, { enable: false }]) {
    const first = withUps();
    await first.read();
    const { accessory, read } = withUps({}, restored(first.accessory));
    await read(changes);
    await read(changes);
    assert.deepEqual(shown(accessory), [0, false, 1, 0, 100, 0, 0], JSON.stringify(changes));
  }
});

test('reading the UPS from HomeKit asks DSM nothing', async () => {
  const { accessory, read, dsm } = withUps();
  await read();
  const before = dsm.calls.length;
  await sensor(accessory)!.getCharacteristic(Characteristic.ContactSensorState).handleGetRequest();
  await battery(accessory)!.getCharacteristic(Characteristic.BatteryLevel).handleGetRequest();
  assert.equal(dsm.calls.length, before);
});

test('switched off in the settings, the UPS services are removed and the others stay', async () => {
  const first = withUps();
  await first.read();
  const others = first.accessory.services.filter((service) => !service.subtype?.startsWith('ups')).length;
  const { accessory, monitor } = withUps({ sensors: { ...nasConfig().sensors, ups: false } }, first.accessory);
  await monitor.poll();
  assert.equal(sensor(accessory), undefined);
  assert.equal(battery(accessory), undefined);
  assert.equal(accessory.services.length, others);
});

test('a UPS service just added and filled is saved to the cache, once', async () => {
  const { accessory, read } = withUps();
  const saves = () => saved.filter((save) => save.accessory === accessory).map((save) => save.ups);
  await read({ enable: false });
  assert.deepEqual(saves(), []);
  const later = withUps({}, accessory);
  await later.read({ status: 'usb_ups_status_battery', charge: -1 });
  assert.deepEqual(saves(), [[1, undefined]]);
  await later.read({ status: 'usb_ups_status_battery', charge: 40 });
  await later.read({ charge: 41 });
  assert.deepEqual(saves(), [[1, undefined], [1, 40]]);
});
