import assert from 'node:assert/strict';
import test from 'node:test';

import { DsmClient } from '../src/dsm.ts';
import { NasMonitor, UPDATE_CHECK_MS } from '../src/monitor.ts';
import { fakeDsm, nasConfig, testLog, UPS_FIXTURE } from './helpers.ts';

/** A monitor on the fake DSM, with a clock and a network the test controls. */
function setUp(overrides: Parameters<typeof nasConfig>[0] = {}) {
  const dsm = fakeDsm();
  const log = testLog();
  const clock = { now: 1_000_000 };
  const net = { up: true, woken: [] as string[] };
  /** A test's own answer to the UPS request, such as one that never comes. */
  const slow: { ups?: () => Promise<unknown>; update?: () => Promise<unknown> } = {};
  const monitor = new NasMonitor(nasConfig(overrides), log, {
    dsm: new DsmClient(nasConfig(overrides), (params) => {
      const own = params.api === 'SYNO.Core.ExternalDevice.UPS' ? slow.ups : params.api === 'SYNO.Core.Upgrade.Server' ? slow.update : undefined;
      return own ? own() : dsm(params);
    }),
    reachable: async () => net.up,
    wake: async (mac, broadcast) => void net.woken.push(`${mac}@${broadcast}`),
    now: () => clock.now,
  });
  return { dsm, log, clock, net, monitor, slow };
}

test('a poll of a NAS that is on reads everything and checks for an update', async () => {
  const { monitor, log, dsm } = setUp();
  let updates = 0;
  monitor.on('update', () => updates++);
  await monitor.poll();
  assert.equal(monitor.snapshot().power, 'on');
  assert.equal(monitor.readings!.temperature, 42);
  assert.equal(monitor.readings!.cpu, 12);
  assert.equal(monitor.readings!.volumes.length, 1);
  assert.equal(monitor.updateAvailable, false);
  assert.equal(updates, 1);
  assert.deepEqual(log.lines, ['info: Diskstation is on']);
  assert.deepEqual(
    dsm.calls.map((call) => `${call.api}.${call.method}`),
    [
      'SYNO.API.Auth.login',
      'SYNO.DSM.Info.getinfo',
      'SYNO.Core.System.Utilization.get',
      'SYNO.Storage.CGI.Storage.load_info',
      'SYNO.Core.System.Status.get',
      'SYNO.Core.ExternalDevice.UPS.get',
      'SYNO.Core.Upgrade.Server.check',
    ],
  );
});

test('the update check runs only every few hours', async () => {
  const { monitor, dsm, clock } = setUp();
  await monitor.poll();
  clock.now += 60_000;
  await monitor.poll();
  assert.equal(dsm.calls.filter((call) => call.api === 'SYNO.Core.Upgrade.Server').length, 1);
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: true };
  clock.now += UPDATE_CHECK_MS;
  await monitor.poll();
  assert.equal(monitor.updateAvailable, true);
});

test('an update shown is checked again once the NAS has been off, as it is to install it', async () => {
  const { monitor, dsm, net, clock } = setUp();
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: true };
  await monitor.poll();
  assert.equal(monitor.updateAvailable, true);
  // Installed: the NAS restarts, two minutes later it answers again with nothing waiting.
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: false };
  net.up = false;
  clock.now += 60_000;
  await monitor.poll();
  net.up = true;
  clock.now += 60_000;
  await monitor.poll();
  assert.equal(monitor.updateAvailable, false);
});

test('an update shown is checked again when the DSM version changes', async () => {
  const { monitor, dsm, clock } = setUp();
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: true };
  await monitor.poll();
  dsm.data['SYNO.Core.Upgrade.Server.check'] = { available: false };
  dsm.data['SYNO.DSM.Info.getinfo'] = { ...(dsm.data['SYNO.DSM.Info.getinfo'] as object), version_string: 'DSM 7.4.1-90080 Update 2' };
  clock.now += 60_000;
  await monitor.poll();
  assert.equal(monitor.updateAvailable, false);
});

test('a NAS that is off keeps its last readings, and the change is logged once', async () => {
  const { monitor, net, log } = setUp();
  await monitor.poll();
  net.up = false;
  await monitor.poll();
  await monitor.poll();
  assert.equal(monitor.snapshot().power, 'off');
  assert.equal(monitor.readings!.temperature, 42, 'the last known');
  assert.deepEqual(log.lines, ['info: Diskstation is on', 'info: Diskstation is off']);
});

test('a NAS that is off at start is not announced as going off', async () => {
  const { monitor, net, log } = setUp();
  net.up = false;
  await monitor.poll();
  assert.deepEqual(log.lines, []);
});

test('a reading that fails is logged once per reason, and its recovery once', async () => {
  const { monitor, dsm, log } = setUp();
  dsm.errors['SYNO.API.Auth.login'] = [400, 400];
  await monitor.poll();
  await monitor.poll();
  assert.equal(monitor.error, 'wrong username or password');
  await monitor.poll();
  assert.equal(monitor.error, undefined);
  assert.deepEqual(log.lines, [
    'info: Diskstation is on',
    'warn: Diskstation: could not read it: wrong username or password',
    'info: Diskstation: reading again',
  ]);
});

test('polls never overlap', async () => {
  const { monitor, dsm } = setUp();
  await Promise.all([monitor.poll(), monitor.poll(), monitor.poll()]);
  assert.equal(dsm.calls.filter((call) => call.method === 'getinfo').length, 1);
});

test('power on sends Wake-on-LAN and shows it starting', async () => {
  const { monitor, net, clock } = setUp();
  net.up = false;
  await monitor.poll();
  await monitor.powerOn();
  assert.deepEqual(net.woken, ['00:11:32:ab:cd:ef@255.255.255.255']);
  assert.equal(monitor.snapshot().power, 'starting');
  assert.equal(monitor.isOn(), true);
  await monitor.powerOn();
  assert.equal(net.woken.length, 1, 'not again while it is starting');
  clock.now += 60_000;
  net.up = true;
  await monitor.poll();
  assert.equal(monitor.snapshot().power, 'on');
});

test('without a MAC address it cannot be woken, and says so', async () => {
  const { monitor, net } = setUp({ mac: undefined });
  net.up = false;
  await monitor.poll();
  await assert.rejects(monitor.powerOn(), /no MAC address/);
  assert.equal(monitor.snapshot().canWake, false);
});

test('power off shuts it down through DSM and shows it stopping', async () => {
  const { monitor, dsm } = setUp();
  await monitor.poll();
  await monitor.powerOff();
  assert.ok(dsm.calls.some((call) => call.api === 'SYNO.Core.System' && call.method === 'shutdown' && call.version === 1));
  assert.equal(monitor.snapshot().power, 'stopping');
  await monitor.powerOff();
  assert.equal(dsm.calls.filter((call) => call.method === 'shutdown').length, 1, 'not again while it is stopping');
});

test('a shutdown DSM refuses is passed on, and the NAS stays on', async () => {
  const { monitor, dsm } = setUp();
  await monitor.poll();
  dsm.errors['SYNO.Core.System.shutdown'] = [105];
  await assert.rejects(monitor.powerOff(), /administrator/);
  assert.equal(monitor.snapshot().power, 'on');
});

test('power off of a NAS that is off does nothing', async () => {
  const { monitor, net, dsm } = setUp();
  net.up = false;
  await monitor.poll();
  await monitor.powerOff();
  assert.equal(dsm.calls.length, 0);
});

test('restart goes through DSM and shows it restarting until it is back', async () => {
  const { monitor, net, clock, dsm } = setUp();
  await monitor.poll();
  await monitor.restart();
  assert.ok(dsm.calls.some((call) => call.method === 'reboot'));
  assert.equal(monitor.snapshot().power, 'restarting');
  net.up = false;
  clock.now += 30_000;
  await monitor.poll();
  assert.equal(monitor.snapshot().power, 'restarting');
  net.up = true;
  clock.now += 90_000;
  await monitor.poll();
  assert.equal(monitor.snapshot().power, 'on');
});

test('a NAS that does not answer cannot be restarted', async () => {
  const { monitor, net } = setUp();
  net.up = false;
  await monitor.poll();
  await assert.rejects(monitor.restart(), /does not answer/);
});

test('stop logs out', async () => {
  const { monitor, dsm } = setUp();
  await monitor.poll();
  await monitor.stop();
  assert.equal(dsm.calls.at(-1)!.method, 'logout');
});

const UPS = 'SYNO.Core.ExternalDevice.UPS.get';
const asked = (dsm: ReturnType<typeof fakeDsm>) => dsm.calls.filter((call) => call.api === 'SYNO.Core.ExternalDevice.UPS');
const upsLines = (log: ReturnType<typeof testLog>) => log.lines.filter((line) => line.includes('UPS'));

/** A monitor with the recorded UPS, and a way to change what DSM says of it. */
function withUps() {
  const set = setUp();
  const answer = (changes: Record<string, unknown> = {}) => void (set.dsm.data[UPS] = { ...UPS_FIXTURE.get, ...changes });
  answer();
  return { ...set, answer };
}

test('without a UPS it is asked at the start, once the NAS was away and every few hours, and nothing is said', async () => {
  const { monitor, dsm, net, clock, log } = setUp();
  await monitor.poll();
  await monitor.poll();
  assert.equal(asked(dsm).length, 1);
  net.up = false;
  await monitor.poll();
  net.up = true;
  await monitor.poll();
  assert.equal(asked(dsm).length, 2);
  clock.now += UPDATE_CHECK_MS - 1;
  await monitor.poll();
  assert.equal(asked(dsm).length, 2);
  clock.now += 1;
  await monitor.poll();
  assert.equal(asked(dsm).length, 3);
  assert.equal(monitor.snapshot().ups, undefined);
  assert.deepEqual(upsLines(log), []);
});

test('with the UPS switched off in the settings DSM is never asked for one', async () => {
  const { monitor, dsm, clock } = setUp({ sensors: { ...nasConfig().sensors, ups: false } });
  dsm.data[UPS] = UPS_FIXTURE.get;
  await monitor.poll();
  clock.now += UPDATE_CHECK_MS;
  await monitor.poll();
  assert.equal(asked(dsm).length, 0);
  assert.equal(monitor.snapshot().ups, undefined);
});

test('a UPS is asked every round, only ever with get, and announced once', async () => {
  const { monitor, dsm, log } = withUps();
  await monitor.poll();
  await monitor.poll();
  assert.deepEqual(asked(dsm).map((call) => [call.method, call.version]), [['get', 1], ['get', 1]]);
  assert.equal(monitor.upsLive, true);
  assert.equal(monitor.snapshot().ups!.live, true);
  assert.equal(monitor.snapshot().ups!.charge, 100);
  assert.deepEqual(upsLines(log), ['info: Diskstation: UPS found: APC Back-UPS ES 650G1']);
});

test('each change of the UPS is logged once, and every listener is told after each round', async () => {
  const { monitor, log, answer } = withUps();
  const seen: (string | undefined)[] = [];
  monitor.on('update', () => seen.push(monitor.ups?.state));
  for (const [status, charge] of [['online', 100], ['battery', 98], ['battery', 90], ['low_batt', 8], ['online', 9], ['online', 10]]) {
    answer({ status: `usb_ups_status_${status}`, charge });
    await monitor.poll();
  }
  // The first round tells twice: once before the update check, due at the start.
  assert.deepEqual(seen, ['online', 'online', 'battery', 'battery', 'low', 'online', 'online']);
  assert.deepEqual(upsLines(log), [
    'info: Diskstation: UPS found: APC Back-UPS ES 650G1',
    'warn: Diskstation: UPS on battery, 98 %',
    'warn: Diskstation: UPS battery low, 8 %',
    'info: Diskstation: UPS back on mains power',
  ]);
});

test('a UPS unplugged, or switched off in DSM, is still asked every round and said to be gone once', async () => {
  const { monitor, dsm, log, answer } = withUps();
  await monitor.poll();
  answer({ usb_ups_connect: false });
  await monitor.poll();
  answer({ enable: false });
  await monitor.poll();
  await monitor.poll();
  assert.equal(asked(dsm).length, 4);
  assert.deepEqual(upsLines(log).slice(1), ['warn: Diskstation: UPS is no longer connected']);
});

test('a status not known is logged once, with the word DSM used', async () => {
  const { monitor, log, answer } = withUps();
  answer({ status: 'usb_ups_status_new' });
  await monitor.poll();
  await monitor.poll();
  assert.equal(monitor.snapshot().ups, undefined, 'none seen yet');
  assert.deepEqual(upsLines(log), ['warn: Diskstation: UPS status not known: usb_ups_status_new']);
});

test('a UPS request that fails leaves the other readings live and is logged once', async () => {
  for (const [code, lines] of [[102, 0], [105, 1]]) {
    const { monitor, dsm, log, clock } = withUps();
    dsm.errors[UPS] = [code, code];
    await monitor.poll();
    assert.equal(monitor.error, undefined);
    assert.equal(monitor.readings!.temperature, 42);
    assert.equal(monitor.upsLive, false);
    await monitor.poll();
    assert.equal(asked(dsm).length, 1, 'not every round where no UPS was seen');
    clock.now += UPDATE_CHECK_MS;
    await monitor.poll();
    assert.equal(upsLines(log).length, lines, String(code));
  }
  const { monitor, dsm, log } = setUp();
  dsm.data[UPS] = {};
  await monitor.poll();
  await monitor.poll();
  assert.equal(monitor.error, undefined);
  assert.deepEqual(upsLines(log), ['warn: Diskstation: UPS status not known: none given']);
});

test('a UPS seen once keeps its last values over a failure, and is asked again in the next round', async () => {
  const { monitor, dsm, log } = withUps();
  await monitor.poll();
  dsm.errors[UPS] = [105, 105];
  await monitor.poll();
  await monitor.poll();
  assert.equal(monitor.upsLive, false);
  assert.equal(monitor.snapshot().ups!.live, false);
  assert.equal(monitor.snapshot().ups!.charge, 100);
  await monitor.poll();
  assert.equal(monitor.upsLive, true);
  assert.equal(asked(dsm).length, 4);
  assert.equal(upsLines(log).filter((line) => line.includes('could not read the UPS')).length, 1);
});

test('a UPS request that times out is made again in the next round', async () => {
  const { monitor, log, slow } = setUp();
  let requests = 0;
  slow.ups = async () => {
    requests++;
    throw new Error('no answer within 15 s');
  };
  await monitor.poll();
  await monitor.poll();
  assert.equal(requests, 2);
  assert.equal(monitor.error, undefined);
  assert.deepEqual(upsLines(log), ['warn: Diskstation: could not read the UPS: no answer within 15 s']);
});

test('a session DSM keeps refusing for the UPS alone does not mean a login every round', async () => {
  const { monitor, dsm } = setUp();
  dsm.errors[UPS] = Array(20).fill(119);
  await monitor.poll();
  await monitor.poll();
  await monitor.poll();
  assert.equal(dsm.logins, 2);
});

test('an update check that fails, as without internet in a power cut, leaves the UPS live', async () => {
  const { monitor, dsm, answer } = withUps();
  answer({ status: 'usb_ups_status_battery' });
  dsm.errors['SYNO.Core.Upgrade.Server.check'] = [117];
  await monitor.poll();
  assert.equal(monitor.error, 'error 117');
  assert.equal(monitor.upsLive, true);
  assert.equal(monitor.ups!.state, 'battery');
});

test('when the other readings fail the UPS is not asked, and its last values are not live', async () => {
  const { monitor, dsm } = withUps();
  await monitor.poll();
  dsm.errors['SYNO.DSM.Info.getinfo'] = [100];
  await monitor.poll();
  assert.equal(asked(dsm).length, 1);
  assert.equal(monitor.upsLive, false);
});

test('a NAS that goes off keeps the last of its UPS, live again once it is back', async () => {
  const { monitor, net, answer } = withUps();
  answer({ status: 'usb_ups_status_battery', charge: 30 });
  await monitor.poll();
  net.up = false;
  await monitor.poll();
  assert.deepEqual([monitor.snapshot().ups!.state, monitor.snapshot().ups!.live], ['battery', false]);
  net.up = true;
  answer();
  await monitor.poll();
  assert.deepEqual([monitor.snapshot().ups!.state, monitor.snapshot().ups!.live], ['online', true]);
});

test('the UPS is read in the one poll timer, which stop clears', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { monitor, dsm } = withUps();
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  monitor.start(30_000);
  await settle();
  t.mock.timers.tick(30_000);
  await settle();
  assert.equal(asked(dsm).length, 2);
  assert.equal(dsm.calls.filter((call) => call.method === 'getinfo').length, 2);
  await monitor.stop();
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(asked(dsm).length, 2);
});

test('a slow UPS request holds up neither the Power switch nor starts a second round', async () => {
  const { monitor, dsm, slow } = setUp();
  let requests = 0;
  let answer: (value: unknown) => void = () => undefined;
  slow.ups = () => {
    requests++;
    return new Promise((resolve) => (answer = resolve));
  };
  const rounds = [monitor.poll()];
  while (!requests) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  rounds.push(monitor.poll());
  assert.equal(rounds[1], rounds[0]);
  assert.equal(monitor.readings!.temperature, 42, 'already read');
  await monitor.powerOff();
  assert.ok(dsm.calls.some((call) => call.method === 'shutdown'));
  answer({ success: true, data: UPS_FIXTURE.get });
  await Promise.all(rounds);
  assert.equal(requests, 1);
  assert.equal(monitor.upsLive, true);
});

test('a session refused for the UPS is tried again after five minutes, even once one was seen', async () => {
  const { monitor, dsm, clock } = withUps();
  await monitor.poll();
  dsm.errors[UPS] = Array(20).fill(119);
  await monitor.poll();
  const [requests, logins] = [asked(dsm).length, dsm.logins];
  await monitor.poll();
  clock.now += 5 * 60_000 - 1;
  await monitor.poll();
  assert.deepEqual([asked(dsm).length, dsm.logins], [requests, logins]);
  assert.equal(monitor.upsLive, false);
  clock.now += 1;
  dsm.errors[UPS] = [];
  await monitor.poll();
  assert.equal(monitor.upsLive, true);
});

test('a session refused where no UPS was seen is tried again after five minutes, not six hours', async () => {
  for (const code of [106, 107, 119]) {
    const { monitor, dsm, clock } = withUps();
    dsm.errors[UPS] = [code, code];
    await monitor.poll();
    clock.now += 5 * 60_000;
    await monitor.poll();
    assert.equal(monitor.upsLive, true, String(code));
  }
});

test('a slow update check does not hold back that the power failed', async () => {
  const { monitor, clock, slow, answer } = withUps();
  await monitor.poll();
  answer({ status: 'usb_ups_status_battery' });
  let answered: (value: unknown) => void = () => undefined;
  slow.update = () => new Promise((resolve) => (answered = resolve));
  const told: unknown[] = [];
  monitor.on('update', () => told.push([monitor.ups?.state, monitor.upsLive]));
  clock.now += UPDATE_CHECK_MS;
  const round = monitor.poll();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(told, [['battery', true]], 'told while the check is still open');
  answered({ success: true, data: {} });
  await round;
  assert.equal(told.length, 2);
});

test('a UPS connected again, and one read again, are each said once', async () => {
  const { monitor, dsm, log, answer } = withUps();
  await monitor.poll();
  answer({ usb_ups_connect: false });
  await monitor.poll();
  answer();
  await monitor.poll();
  await monitor.poll();
  dsm.errors[UPS] = [117];
  await monitor.poll();
  await monitor.poll();
  await monitor.poll();
  assert.deepEqual(upsLines(log).slice(1), [
    'warn: Diskstation: UPS is no longer connected',
    'info: Diskstation: UPS connected again',
    'warn: Diskstation: could not read the UPS: error 117',
    'info: Diskstation: reading the UPS again',
  ]);
});

test('a DSM without the UPS API that gets one later does not say it is reading again', async () => {
  const { monitor, dsm, log, clock } = withUps();
  dsm.errors[UPS] = [102];
  await monitor.poll();
  clock.now += UPDATE_CHECK_MS;
  await monitor.poll();
  assert.deepEqual(upsLines(log), ['info: Diskstation: UPS found: APC Back-UPS ES 650G1']);
});
