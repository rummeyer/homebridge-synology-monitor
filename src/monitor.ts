/**
 * One NAS: polled every so often for whether it answers and what it reads,
 * and woken, shut down or restarted on request. HomeKit and the dashboard
 * both show what this knows and both act through it.
 */
import { EventEmitter } from 'node:events';

import type { Logging } from 'homebridge';

import type { NasConfig } from './config.ts';
import { describe, DsmClient, DsmError } from './dsm.ts';
import { reachable as tcpReachable, wake as sendWake } from './network.ts';
import { PowerTracker } from './power.ts';
import type { PowerState } from './power.ts';
import { readInfo, readStatus, readStorage, readUpdate, readUps, readUtilization, upsKnown } from './readings.ts';
import type { Readings, Ups } from './readings.ts';

/**
 * How often to ask DSM whether an update is waiting; it checks only daily itself.
 * Also how long after DSM said there is no UPS before asking for one again.
 */
export const UPDATE_CHECK_MS = 6 * 3600 * 1000;

/** DSM's codes after which a NAS that never had a UPS is not asked again for a while. */
const NO_UPS_CODES = new Set([102, 103, 104, 105]);
/** DSM's codes for a session it will not take: each try logs in anew, so the UPS then waits a little, seen or not. */
const SESSION_CODES = new Set([106, 107, 119]);
const SESSION_WAIT_MS = 5 * 60 * 1000;

/** What the dashboard is sent about one NAS. */
export interface NasSnapshot {
  name: string;
  host: string;
  power: PowerState;
  canWake: boolean;
  readings?: Readings;
  updateAvailable?: boolean;
  /** Why the last reading failed while the NAS answered, if it did. */
  error?: string;
  /** The UPS, once one was seen; not `live` when these are the last known. */
  ups?: Ups & { live: boolean };
}

export interface MonitorDeps {
  dsm?: DsmClient;
  reachable?: (host: string, port: number) => Promise<boolean>;
  wake?: (mac: string, broadcast: string) => Promise<void>;
  now?: () => number;
}

export class NasMonitor extends EventEmitter<{ update: [] }> {
  readonly config: NasConfig;
  readonly power = new PowerTracker();
  readings: Readings | undefined;
  updateAvailable: boolean | undefined;
  error: string | undefined;
  /** What DSM last said about a UPS. */
  ups: Ups | undefined;
  /** Whether it said so in the last round. */
  upsLive = false;

  readonly #log: Logging;
  readonly #dsm: DsmClient;
  readonly #reachable: (host: string, port: number) => Promise<boolean>;
  readonly #wake: (mac: string, broadcast: string) => Promise<void>;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | undefined;
  #polling: Promise<void> | undefined;
  /**
   * When DSM was last asked for an update; never yet means at the next reading. Forgotten when
   * the NAS stops answering, as it does to install one, and when its version changes: an update
   * waiting before is installed then (25.11.2026: Update 2 installed, the reboot over in two
   * minutes, and *update available* shown for six hours after it).
   */
  #lastUpdateCheck: number | undefined;
  /** Whether a UPS has said what it is doing since the start; from then on it is asked every round. */
  #upsSeen = false;
  /** Until when DSM is not asked about a UPS; unset while it is to be asked at the next reading. */
  #upsWaitUntil: number | undefined;
  /** What was last logged about the UPS and about failing to read it, so each change is logged once. */
  #upsNoted: string | undefined;
  #upsError: string | undefined;
  /** Whether it was warned that the UPS was gone, or could not be read, so its return is said once. */
  #upsGone = false;
  #upsUnread = false;
  #upsOnBattery = false;
  /** What was last logged about whether it answers, so each change is logged once. */
  #wasReachable: boolean | undefined;

  constructor(config: NasConfig, log: Logging, deps: MonitorDeps = {}) {
    super();
    this.config = config;
    this.#log = log;
    this.#dsm = deps.dsm ?? new DsmClient(config);
    this.#reachable = deps.reachable ?? tcpReachable;
    this.#wake = deps.wake ?? sendWake;
    this.#now = deps.now ?? Date.now;
  }

  /** Polls now and then every *intervalMs*. */
  start(intervalMs: number): void {
    void this.poll();
    this.#timer = setInterval(() => void this.poll(), intervalMs);
  }

  async stop(): Promise<void> {
    clearInterval(this.#timer);
    await this.#dsm.logout();
  }

  /** One round: does it answer, and if so what does it read. Rounds never overlap. */
  poll(): Promise<void> {
    this.#polling ??= this.#round().finally(() => {
      this.#polling = undefined;
    });
    return this.#polling;
  }

  /** The Power switch: on while on, starting or restarting. */
  isOn(): boolean {
    return this.power.isOn(this.#now());
  }

  snapshot(): NasSnapshot {
    return {
      name: this.config.name,
      host: this.config.host,
      power: this.power.state(this.#now()),
      canWake: Boolean(this.config.mac),
      readings: this.readings,
      updateAvailable: this.updateAvailable,
      error: this.error,
      ups: this.#upsSeen && this.ups ? { ...this.ups, live: this.upsLive } : undefined,
    };
  }

  /** Sends the Wake-on-LAN packet. */
  async powerOn(): Promise<void> {
    if (!this.config.mac) {
      throw new Error(`${this.config.name} has no MAC address set, so it cannot be woken`);
    }
    if (this.isOn()) {
      return;
    }
    await this.#wake(this.config.mac, this.config.broadcast);
    this.#log.info(`${this.config.name}: Wake-on-LAN sent to ${this.config.mac}`);
    this.power.expect('starting', this.config.startupSeconds, this.#now());
    this.emit('update');
  }

  /** Shuts the NAS down through DSM. */
  async powerOff(): Promise<void> {
    if (!this.isOn()) {
      return;
    }
    if (!this.power.reachable) {
      throw new Error(`${this.config.name} does not answer yet, so it cannot be shut down`);
    }
    await this.#system('shutdown', 'shutting down', 'stopping', this.config.shutdownSeconds);
  }

  /** Restarts the NAS through DSM. */
  async restart(): Promise<void> {
    if (!this.power.reachable) {
      throw new Error(`${this.config.name} does not answer, so it cannot be restarted`);
    }
    await this.#system('reboot', 'restarting', 'restarting', this.config.shutdownSeconds + this.config.startupSeconds);
  }

  /** Has DSM shut down or restart the NAS, whose session ends with it, and waits *seconds* for it to get there. */
  async #system(method: 'shutdown' | 'reboot', doing: string, state: 'stopping' | 'restarting', seconds: number): Promise<void> {
    await this.#dsm.call('SYNO.Core.System', 1, method);
    this.#log.info(`${this.config.name}: ${doing}`);
    this.#dsm.forget();
    this.power.expect(state, seconds, this.#now());
    this.emit('update');
  }

  async #round(): Promise<void> {
    const answers = await this.#reachable(this.config.host, this.config.port);
    this.power.seen(answers, this.#now());
    if (answers !== this.#wasReachable) {
      if (answers || this.#wasReachable !== undefined) {
        this.#log.info(`${this.config.name} is ${answers ? 'on' : 'off'}`);
      }
      this.#wasReachable = answers;
    }
    if (answers) {
      await this.#read();
    } else {
      this.#dsm.forget();
      this.error = undefined;
      this.#lastUpdateCheck = undefined;
      this.upsLive = false;
      this.#upsWaitUntil = undefined;
    }
    this.emit('update');
  }

  async #read(): Promise<void> {
    let upsLive = false;
    try {
      const [info, utilization, storage, status] = [
        await this.#dsm.call('SYNO.DSM.Info', 2, 'getinfo'),
        await this.#dsm.call('SYNO.Core.System.Utilization', 1, 'get'),
        await this.#dsm.call('SYNO.Storage.CGI.Storage', 1, 'load_info'),
        await this.#dsm.call('SYNO.Core.System.Status', 1, 'get'),
      ];
      const stored = readStorage(storage);
      const before = this.readings?.version;
      this.readings = {
        ...readInfo(info),
        ...readUtilization(utilization),
        ...stored,
        problems: [...readStatus(status), ...stored.problems],
        at: this.#now(),
      };
      // Before the update check, which needs the internet: in a power cut the router may be off.
      upsLive = await this.#readUps();
      const updated = before !== undefined && this.readings.version !== before;
      if (updated || this.#lastUpdateCheck === undefined || this.#now() - this.#lastUpdateCheck >= UPDATE_CHECK_MS) {
        // The check can take long without internet, as in a power cut: tell of the UPS first.
        if (this.#upsSeen || (upsLive && this.ups?.state !== 'none')) {
          this.upsLive = upsLive;
          this.emit('update');
        }
        this.updateAvailable = readUpdate(await this.#dsm.call('SYNO.Core.Upgrade.Server', 1, 'check'));
        this.#lastUpdateCheck = this.#now();
      }
      if (this.error) {
        this.#log.info(`${this.config.name}: reading again`);
      }
      this.error = undefined;
    } catch (error) {
      const message = error instanceof DsmError ? describe(error.code) : (error as Error).message;
      // A NAS starting up answers before DSM can log in; only a new reason is worth a line.
      if (message !== this.error) {
        this.#log.warn(`${this.config.name}: could not read it: ${message}`);
      }
      this.error = message;
    }
    this.upsLive = upsLive;
  }

  /** Asks DSM about a UPS if it is time to, and says whether it answered. Never fails: nothing else depends on it. */
  async #readUps(): Promise<boolean> {
    const waiting = this.#upsWaitUntil !== undefined && this.#now() < this.#upsWaitUntil;
    if (!this.config.sensors.ups || waiting) {
      return false;
    }
    try {
      this.ups = readUps(await this.#dsm.call('SYNO.Core.ExternalDevice.UPS', 1, 'get'));
    } catch (error) {
      const code = error instanceof DsmError ? error.code : undefined;
      this.#upsWaitUntil =
        code !== undefined && SESSION_CODES.has(code)
          ? this.#now() + SESSION_WAIT_MS
          : !this.#upsSeen && code !== undefined && NO_UPS_CODES.has(code)
            ? this.#now() + UPDATE_CHECK_MS
            : undefined;
      const message = code === undefined ? (error as Error).message : describe(code);
      if (message !== this.#upsError) {
        const line = `${this.config.name}: could not read the UPS: ${message}`;
        // A DSM without this API is no fault where no UPS was ever seen.
        if (!this.#upsSeen && code !== undefined && code >= 102 && code <= 104) {
          this.#log.debug(line);
        } else {
          this.#log.warn(line);
          this.#upsUnread = true;
        }
        this.#upsError = message;
      }
      return false;
    }
    this.#upsError = undefined;
    if (this.#upsUnread) {
      this.#upsUnread = false;
      this.#log.info(`${this.config.name}: reading the UPS again`);
    }
    this.#noteUps(this.ups);
    this.#upsWaitUntil = !this.#upsSeen && this.ups.state === 'none' ? this.#now() + UPDATE_CHECK_MS : undefined;
    return true;
  }

  /** Logs what changed about the UPS since it was last logged. */
  #noteUps(ups: Ups): void {
    const name = this.config.name;
    if (upsKnown(ups) && !this.#upsSeen) {
      this.#upsSeen = true;
      this.#log.info(`${name}: UPS found${ups.name ? `: ${ups.name}` : ''}`);
    }
    if (upsKnown(ups) && this.#upsGone) {
      this.#upsGone = false;
      this.#log.info(`${name}: UPS connected again`);
    }
    // Unplugged, or switched off in DSM, is the same to the user.
    const state = ups.state === 'none' ? 'disconnected' : ups.state;
    const noted = state === 'unknown' ? `unknown ${ups.status}` : state;
    if (noted === this.#upsNoted) {
      return;
    }
    this.#upsNoted = noted;
    const charge = ups.charge === undefined ? '' : `, ${ups.charge} %`;
    if (state === 'battery' || state === 'low') {
      this.#upsOnBattery = true;
      this.#log.warn(`${name}: UPS ${state === 'low' ? 'battery low' : 'on battery'}${charge}`);
    } else if (state === 'online' && this.#upsOnBattery) {
      this.#upsOnBattery = false;
      this.#log.info(`${name}: UPS back on mains power`);
    } else if (state === 'disconnected' && this.#upsSeen) {
      this.#upsGone = true;
      this.#log.warn(`${name}: UPS is no longer connected`);
    } else if (state === 'unknown') {
      this.#log.warn(`${name}: UPS status not known: ${ups.status ?? 'none given'}`);
    }
  }
}
