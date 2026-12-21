import FakeGatoHistoryModule from 'fakegato-history';
import { Characteristic, Service } from 'homebridge';
import { hap } from '../hap';
import { groupByEndpoint } from '../helpers';
import { BasicLogger } from '../logger';
import { ExposesEntry, ExposesEntryWithProperty, ExposesKnownTypes, exposesHasProperty, exposesIsPublished } from '../z2mModels';
import { BasicAccessory, ServiceCreator, ServiceHandler } from './interfaces';
import { CharacteristicMonitor, PassthroughCharacteristicMonitor } from './monitor';

// Custom Service UUID (from homebridge-3em-energy-meter, proven in Eve app)
const ELECTRICAL_SERVICE_UUID = '00000001-0000-1777-8000-775D67EC4377';

// Eve Characteristic UUIDs
const CHARACTERISTIC_WATT_UUID = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
const CHARACTERISTIC_VOLT_UUID = 'E863F10A-079E-48FF-8F27-9C2605A29F52';
const CHARACTERISTIC_AMPERE_UUID = 'E863F126-079E-48FF-8F27-9C2605A29F52';
const CHARACTERISTIC_KWH_UUID = 'E863F10C-079E-48FF-8F27-9C2605A29F52';

// Characteristic Names
const CHARACTERISTIC_WATT_NAME = 'Consumption';
const CHARACTERISTIC_VOLT_NAME = 'Voltage';
const CHARACTERISTIC_AMPERE_NAME = 'Current';
const CHARACTERISTIC_KWH_NAME = 'Total Consumption';
const CHARACTERISTIC_PRODUCED_KWH_NAME = 'Total Production';

// Property names with fallbacks (first match wins)
const POWER_NAMES = ['power', 'active_power', 'load'];
const VOLTAGE_NAMES = ['voltage', 'mains_voltage', 'rms_voltage'];
const CURRENT_NAMES = ['current'];
const ENERGY_CONSUMED_NAMES = ['energy', 'consumed_energy', 'energy_consumed'];
const ENERGY_PRODUCED_NAMES = ['produced_energy', 'energy_produced'];

// All electrical property names (for filtering)
const ALL_ELECTRICAL_NAMES = new Set([
  ...POWER_NAMES,
  ...VOLTAGE_NAMES,
  ...CURRENT_NAMES,
  ...ENERGY_CONSUMED_NAMES,
  ...ENERGY_PRODUCED_NAMES,
]);

interface ElectricalExposes {
  power?: ExposesEntryWithProperty;
  voltage?: ExposesEntryWithProperty;
  current?: ExposesEntryWithProperty;
  energy?: ExposesEntryWithProperty;
}

function findExpose(exposes: ExposesEntryWithProperty[], names: string[]): ExposesEntryWithProperty | undefined {
  for (const name of names) {
    const found = exposes.find((e) => e.name === name && e.type === ExposesKnownTypes.NUMERIC);
    if (found) {
      return found;
    }
  }
  return undefined;
}

// Helper functions to create characteristics (following air_pressure.ts pattern)
function createWattCharacteristic(): Characteristic {
  const characteristic = new hap.Characteristic(CHARACTERISTIC_WATT_NAME, CHARACTERISTIC_WATT_UUID, {
    format: hap.Formats.FLOAT,
    perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
    minValue: 0,
    maxValue: 65535,
    minStep: 0.1,
  });
  characteristic.value = 0;
  return characteristic;
}

function createVoltCharacteristic(): Characteristic {
  const characteristic = new hap.Characteristic(CHARACTERISTIC_VOLT_NAME, CHARACTERISTIC_VOLT_UUID, {
    format: hap.Formats.FLOAT,
    perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
    minValue: 0,
    maxValue: 500,
    minStep: 0.1,
  });
  characteristic.value = 0;
  return characteristic;
}

function createAmpereCharacteristic(): Characteristic {
  const characteristic = new hap.Characteristic(CHARACTERISTIC_AMPERE_NAME, CHARACTERISTIC_AMPERE_UUID, {
    format: hap.Formats.FLOAT,
    perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
    minValue: 0,
    maxValue: 100,
    minStep: 0.001,
  });
  characteristic.value = 0;
  return characteristic;
}

function createKilowattHourCharacteristic(): Characteristic {
  const characteristic = new hap.Characteristic(CHARACTERISTIC_KWH_NAME, CHARACTERISTIC_KWH_UUID, {
    format: hap.Formats.FLOAT,
    perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
    minValue: 0,
    maxValue: 4294967295,
    minStep: 0.001,
  });
  characteristic.value = 0;
  return characteristic;
}

function createProducedKilowattHourCharacteristic(): Characteristic {
  const characteristic = new hap.Characteristic(CHARACTERISTIC_PRODUCED_KWH_NAME, CHARACTERISTIC_KWH_UUID, {
    format: hap.Formats.FLOAT,
    perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY],
    minValue: 0,
    maxValue: 4294967295,
    minStep: 0.001,
  });
  characteristic.value = 0;
  return characteristic;
}

function createElectricalSensorService(displayName: string, subtype?: string): Service {
  return new hap.Service(displayName, ELECTRICAL_SERVICE_UUID, subtype);
}

// Helper to get or add a custom characteristic (for characteristics not in HAP spec)
function getOrAddCustomCharacteristic(service: Service, name: string, factory: () => Characteristic): Characteristic {
  const existing = service.getCharacteristic(name);
  if (existing) {
    return existing;
  }
  return service.addCharacteristic(factory());
}

interface EveHistoryService {
  addEntry(entry: { time: number; power?: number }): void;
}

// fakegato-history stores its "global" timer and storage on the homebridge object it was
// given. It keeps a single module-level reference to the last one, so all electrical
// sensors must share one context; otherwise teardown of one sensor touches another's.
interface FakeGatoHomebridge {
  hap?: unknown;
  user?: { storagePath(): string };
  globalFakeGatoTimer?: {
    getSubscriber?(service: EveHistoryService): unknown;
    unsubscribe(service: EveHistoryService): void;
  };
  globalFakeGatoStorage?: {
    getWriter?(service: EveHistoryService): unknown;
    delWriter(service: EveHistoryService): void;
  };
}

interface FakeGatoWriter {
  service?: EveHistoryService;
  storage?: string;
  storageHandler?: { writeFile(path: string, data: string, encoding: string, callback: (error: unknown) => void): void };
  path?: string;
  fileName?: string;
  callback?: unknown;
}

let fakeGatoHomebridge: FakeGatoHomebridge | undefined;

function getFakeGatoHomebridge(accessory: BasicAccessory): FakeGatoHomebridge {
  if (fakeGatoHomebridge === undefined) {
    const platform = (accessory as unknown as { platform?: { api?: { user?: { storagePath?: () => string } } } }).platform;
    const storagePath = platform?.api?.user?.storagePath?.() ?? process.cwd();
    fakeGatoHomebridge = { hap, user: { storagePath: () => storagePath } };
  }
  return fakeGatoHomebridge;
}

// Duration covered by a single Eve history sample. FakeGato averages samples by count,
// so reports are collapsed into equal-length, time-weighted average samples to make its
// average match the actual energy usage.
const EVE_HISTORY_SAMPLE_INTERVAL_SECONDS = 60;

// Maximum time a single report is trusted to represent. Longer gaps between reports are
// discarded instead of being attributed to the last known value.
const EVE_HISTORY_MAX_HOLD_SECONDS = 10 * 60;

const TIME_EPSILON = 1e-9;

// fakegato retries a queued write every 100 ms and has no way to cancel that retry.
// Deleting the writer while a retry is pending makes it dereference a missing writer,
// which throws outside any of our try/catch blocks and leaves the shared storage stuck.
// Instead the writer is retired in place: it keeps answering lookups (through a WeakRef,
// so the removed accessory can still be collected) but discards any pending write.
function retireStorageWriter(storage: NonNullable<FakeGatoHomebridge['globalFakeGatoStorage']>, service: EveHistoryService): void {
  const writer = storage.getWriter?.(service) as FakeGatoWriter | undefined;
  if (writer === undefined) {
    return;
  }

  const weakService = new WeakRef(service);
  Object.defineProperty(writer, 'service', {
    get: () => weakService.deref(),
    configurable: true,
  });

  writer.storage = 'fs';
  writer.path = '';
  writer.fileName = '';
  writer.callback = undefined;
  writer.storageHandler = {
    // Discard the write; the entry itself stays, as fakegato may still retry it and
    // deleting it is exactly what would make the retry throw.
    writeFile: (_path, _data, _encoding, callback) => callback(null),
  };
}

/**
 * Collapses bursts of power reports into fixed-length samples, each holding the
 * time-weighted average power of exactly one interval. A burst of reports within a
 * minute thus counts as a single (averaged) sample for that minute.
 */
export class PowerHistorySampler {
  private lastPower: number | undefined;
  private lastTimeSeconds: number | undefined;
  private pendingPowerSeconds = 0;
  private pendingSeconds = 0;

  constructor(
    private readonly intervalSeconds: number = EVE_HISTORY_SAMPLE_INTERVAL_SECONDS,
    private readonly maxHoldSeconds: number = EVE_HISTORY_MAX_HOLD_SECONDS
  ) {}

  /** Adds a power report (in W) at the given time (in seconds). Returns the samples whose interval completed. */
  add(power: number, timeSeconds: number): { time: number; power: number }[] {
    const samples: { time: number; power: number }[] = [];
    if (this.lastPower !== undefined && this.lastTimeSeconds !== undefined) {
      const elapsed = timeSeconds - this.lastTimeSeconds;
      if (elapsed < 0) {
        // Ignore out-of-order reports completely: replacing the baseline would make
        // the next interval overlap with a sample that was already emitted.
        return samples;
      }
      if (elapsed > this.maxHoldSeconds) {
        // Too long since the last report: don't pretend the old value held all this time.
        this.pendingPowerSeconds = 0;
        this.pendingSeconds = 0;
      } else if (elapsed > 0) {
        let remaining = elapsed;
        let consumed = 0;
        while (remaining > TIME_EPSILON) {
          const chunk = Math.min(remaining, Math.max(0, this.intervalSeconds - this.pendingSeconds));
          this.pendingPowerSeconds += this.lastPower * chunk;
          this.pendingSeconds += chunk;
          remaining -= chunk;
          consumed += chunk;
          if (this.pendingSeconds + TIME_EPSILON >= this.intervalSeconds) {
            samples.push({
              time: Math.round(this.lastTimeSeconds + consumed),
              power: this.pendingPowerSeconds / this.pendingSeconds,
            });
            this.pendingPowerSeconds = 0;
            this.pendingSeconds = 0;
          }
        }
      }
    }
    this.lastPower = power;
    this.lastTimeSeconds = timeSeconds;
    return samples;
  }

  reset(): void {
    this.lastPower = undefined;
    this.lastTimeSeconds = undefined;
    this.pendingPowerSeconds = 0;
    this.pendingSeconds = 0;
  }
}

export class ElectricalSensorHandler implements ServiceHandler {
  protected log: BasicLogger;
  protected monitors: CharacteristicMonitor[] = [];
  protected service: Service;
  protected serviceName: string;
  identifier = '';

  private readonly powerExpose?: ExposesEntryWithProperty;
  private readonly voltageExpose?: ExposesEntryWithProperty;
  private readonly currentExpose?: ExposesEntryWithProperty;
  private readonly energyExpose?: ExposesEntryWithProperty;

  // Eve history service (optional). Exposes consumption history to the Eve app.
  protected historyService?: EveHistoryService;
  private fakeGatoHomebridge?: FakeGatoHomebridge;
  private readonly historySampler = new PowerHistorySampler();

  constructor(accessory: BasicAccessory, electricalExposes: ElectricalExposes, endpoint: string | undefined) {
    this.log = accessory.log;
    this.serviceName = accessory.getDefaultServiceDisplayName(endpoint);
    this.identifier = ElectricalSensorHandler.generateIdentifier(endpoint);

    this.service = accessory.getOrAddService(createElectricalSensorService(this.serviceName, endpoint));

    // Setup Eve history service (best effort; requires a real Homebridge accessory)
    try {
      const platformAccessory = accessory.getPlatformAccessory?.();
      // Only create an Eve history service for single-endpoint accessories. Multi-endpoint
      // devices share one PlatformAccessory, and fakegato-history reuses a single history
      // service across handlers, which would corrupt per-endpoint histories.
      if (platformAccessory !== undefined && endpoint === undefined) {
        const homebridge = getFakeGatoHomebridge(accessory);
        this.fakeGatoHomebridge = homebridge;
        type FakeGatoHistoryFactory = (
          homebridge: unknown
        ) => new (
          type: string,
          accessory: unknown,
          options?: { storage?: string; log?: BasicLogger; filename?: string; disableRepeatLastData?: boolean }
        ) => EveHistoryService;
        const FakeGatoHistoryService = (FakeGatoHistoryModule as unknown as FakeGatoHistoryFactory)(homebridge);
        this.historyService = new FakeGatoHistoryService('energy', platformAccessory, {
          storage: 'fs',
          log: this.log,
          // Use the accessory UUID: unique per accessory, unlike the display name.
          filename: `${platformAccessory.UUID}_persist.json`,
          // Don't repeat the last sample every 10 minutes: power readings only arrive
          // when the device reports them, so repeated entries would be fabricated.
          disableRepeatLastData: true,
        });
        accessory.log.debug(`Configured Eve history service for ${this.serviceName}`);
      }
    } catch (error) {
      accessory.log.debug(`Eve history service not available for ${this.serviceName}: ${error}`);
    }

    accessory.log.debug(`Configuring ElectricalSensor for ${this.serviceName}`);

    // Add characteristics based on available exposes (using getOrAdd to handle cached services)
    if (electricalExposes.power) {
      this.powerExpose = electricalExposes.power;
      getOrAddCustomCharacteristic(this.service, CHARACTERISTIC_WATT_NAME, createWattCharacteristic);
      this.monitors.push(new PassthroughCharacteristicMonitor(electricalExposes.power.property, this.service, CHARACTERISTIC_WATT_NAME));
    }

    if (electricalExposes.voltage) {
      this.voltageExpose = electricalExposes.voltage;
      getOrAddCustomCharacteristic(this.service, CHARACTERISTIC_VOLT_NAME, createVoltCharacteristic);
      this.monitors.push(new PassthroughCharacteristicMonitor(electricalExposes.voltage.property, this.service, CHARACTERISTIC_VOLT_NAME));
    }

    if (electricalExposes.current) {
      this.currentExpose = electricalExposes.current;
      getOrAddCustomCharacteristic(this.service, CHARACTERISTIC_AMPERE_NAME, createAmpereCharacteristic);
      this.monitors.push(
        new PassthroughCharacteristicMonitor(electricalExposes.current.property, this.service, CHARACTERISTIC_AMPERE_NAME)
      );
    }

    if (electricalExposes.energy) {
      this.energyExpose = electricalExposes.energy;
      getOrAddCustomCharacteristic(this.service, CHARACTERISTIC_KWH_NAME, createKilowattHourCharacteristic);
      this.monitors.push(new PassthroughCharacteristicMonitor(electricalExposes.energy.property, this.service, CHARACTERISTIC_KWH_NAME));
    }
  }

  get mainCharacteristics(): (Characteristic | undefined)[] {
    const characteristics: (Characteristic | undefined)[] = [];
    if (this.powerExpose) {
      characteristics.push(this.service.getCharacteristic(CHARACTERISTIC_WATT_NAME));
    }
    if (this.voltageExpose) {
      characteristics.push(this.service.getCharacteristic(CHARACTERISTIC_VOLT_NAME));
    }
    if (this.currentExpose) {
      characteristics.push(this.service.getCharacteristic(CHARACTERISTIC_AMPERE_NAME));
    }
    if (this.energyExpose) {
      characteristics.push(this.service.getCharacteristic(CHARACTERISTIC_KWH_NAME));
    }
    return characteristics;
  }

  get getableKeys(): string[] {
    const keys: string[] = [];
    if (this.powerExpose) {
      keys.push(this.powerExpose.property);
    }
    if (this.voltageExpose) {
      keys.push(this.voltageExpose.property);
    }
    if (this.currentExpose) {
      keys.push(this.currentExpose.property);
    }
    if (this.energyExpose) {
      keys.push(this.energyExpose.property);
    }
    return keys;
  }

  updateState(state: Record<string, unknown>): void {
    this.monitors.forEach((m) => m.callback(state, this.log));

    // Feed Eve history service (best effort)
    try {
      if (this.historyService !== undefined) {
        const power = this.powerExpose !== undefined ? state[this.powerExpose.property] : undefined;
        if (typeof power === 'number' && Number.isFinite(power)) {
          // Eve energy history encodes power * 10 in 16 bits (max 6553.5 W) and cannot
          // represent export (negative) power, so clamp into 0..6553.5.
          const clampedPower = Math.min(Math.max(power, 0), 6553.5);
          const samples = this.historySampler.add(clampedPower, Date.now() / 1000);
          for (const sample of samples) {
            this.historyService.addEntry(sample);
            this.log.debug(`Fed Eve history entry for ${this.serviceName}: ${JSON.stringify(sample)}`);
          }
        } else {
          this.log.debug(`No power reading for ${this.serviceName}; skipping Eve history sample.`);
        }
      }
    } catch (error) {
      this.log.debug(`Eve history update failed for ${this.serviceName}: ${error}`);
    }
  }

  /** Releases the Eve history timer/storage subscriptions when this handler is no longer used. */
  remove(): void {
    this.historySampler.reset();
    if (this.historyService === undefined) {
      return;
    }

    try {
      const timer = this.fakeGatoHomebridge?.globalFakeGatoTimer;
      if (timer !== undefined && timer.getSubscriber?.(this.historyService) !== undefined) {
        timer.unsubscribe(this.historyService);
      }
      const storage = this.fakeGatoHomebridge?.globalFakeGatoStorage;
      if (storage !== undefined && storage.getWriter?.(this.historyService) !== undefined) {
        retireStorageWriter(storage, this.historyService);
      }
    } catch (error) {
      this.log.debug(`Eve history teardown failed for ${this.serviceName}: ${error}`);
    }
    this.historyService = undefined;
  }

  static generateIdentifier(endpoint: string | undefined): string {
    let identifier = ELECTRICAL_SERVICE_UUID;
    if (endpoint !== undefined) {
      identifier += '_' + endpoint.trim();
    }
    return identifier;
  }
}

export class ProducedEnergySensorHandler implements ServiceHandler {
  protected log: BasicLogger;
  protected monitors: CharacteristicMonitor[] = [];
  protected service: Service;
  protected serviceName: string;
  identifier = '';

  private static readonly SUBTYPE = 'produced';
  private readonly producedEnergyExpose: ExposesEntryWithProperty;

  constructor(accessory: BasicAccessory, producedEnergyExpose: ExposesEntryWithProperty, endpoint: string | undefined) {
    this.log = accessory.log;
    this.producedEnergyExpose = producedEnergyExpose;

    const subType = endpoint === undefined ? ProducedEnergySensorHandler.SUBTYPE : `${endpoint} ${ProducedEnergySensorHandler.SUBTYPE}`;
    this.serviceName = accessory.getDefaultServiceDisplayName(subType);
    this.identifier = ProducedEnergySensorHandler.generateIdentifier(endpoint);

    this.service = accessory.getOrAddService(createElectricalSensorService(this.serviceName, subType));

    accessory.log.debug(`Configuring ProducedEnergySensor for ${this.serviceName}`);

    // Add kWh characteristic for produced energy (using getOrAdd to handle cached services)
    getOrAddCustomCharacteristic(this.service, CHARACTERISTIC_PRODUCED_KWH_NAME, createProducedKilowattHourCharacteristic);
    this.monitors.push(new PassthroughCharacteristicMonitor(producedEnergyExpose.property, this.service, CHARACTERISTIC_PRODUCED_KWH_NAME));
  }

  get mainCharacteristics(): (Characteristic | undefined)[] {
    return [this.service.getCharacteristic(CHARACTERISTIC_PRODUCED_KWH_NAME)];
  }

  get getableKeys(): string[] {
    return [this.producedEnergyExpose.property];
  }

  updateState(state: Record<string, unknown>): void {
    this.monitors.forEach((m) => m.callback(state, this.log));
  }

  static generateIdentifier(endpoint: string | undefined): string {
    let identifier = `${ProducedEnergySensorHandler.SUBTYPE}_${ELECTRICAL_SERVICE_UUID}`;
    if (endpoint !== undefined) {
      identifier += '_' + endpoint.trim();
    }
    return identifier;
  }
}

export class ElectricalSensorCreator implements ServiceCreator {
  createServicesFromExposes(accessory: BasicAccessory, exposes: ExposesEntry[]): void {
    // Filter for numeric electrical exposes
    const electricalExposes = exposes
      .filter(
        (e) => exposesHasProperty(e) && exposesIsPublished(e) && e.type === ExposesKnownTypes.NUMERIC && ALL_ELECTRICAL_NAMES.has(e.name)
      )
      .map((e) => e as ExposesEntryWithProperty);

    if (electricalExposes.length === 0) {
      return;
    }

    // Group by endpoint
    const endpointMap = groupByEndpoint(electricalExposes);

    endpointMap.forEach((endpointExposes, endpoint) => {
      // Find exposes for consumed electrical properties (power, voltage, current, energy)
      const electricalData: ElectricalExposes = {
        power: findExpose(endpointExposes, POWER_NAMES),
        voltage: findExpose(endpointExposes, VOLTAGE_NAMES),
        current: findExpose(endpointExposes, CURRENT_NAMES),
        energy: findExpose(endpointExposes, ENERGY_CONSUMED_NAMES),
      };

      // Only create electrical sensor if we have power, current, or energy
      // (voltage alone is typically just battery voltage, not useful for power monitoring)
      const hasPowerCurrentOrEnergy =
        electricalData.power !== undefined || electricalData.current !== undefined || electricalData.energy !== undefined;

      if (hasPowerCurrentOrEnergy && !accessory.isServiceHandlerIdKnown(ElectricalSensorHandler.generateIdentifier(endpoint))) {
        this.createElectricalSensorHandler(accessory, electricalData, endpoint);
      }

      // Find and create produced energy sensor separately
      const producedEnergyExpose = findExpose(endpointExposes, ENERGY_PRODUCED_NAMES);

      if (
        producedEnergyExpose !== undefined &&
        !accessory.isServiceHandlerIdKnown(ProducedEnergySensorHandler.generateIdentifier(endpoint))
      ) {
        this.createProducedEnergySensorHandler(accessory, producedEnergyExpose, endpoint);
      }
    });
  }

  private createElectricalSensorHandler(
    accessory: BasicAccessory,
    electricalExposes: ElectricalExposes,
    endpoint: string | undefined
  ): void {
    try {
      const handler = new ElectricalSensorHandler(accessory, electricalExposes, endpoint);
      accessory.registerServiceHandler(handler);
    } catch (error) {
      accessory.log.warn(`Failed to setup electrical sensor for accessory ${accessory.displayName} on endpoint "${endpoint}": ${error}`);
    }
  }

  private createProducedEnergySensorHandler(
    accessory: BasicAccessory,
    producedEnergyExpose: ExposesEntryWithProperty,
    endpoint: string | undefined
  ): void {
    try {
      const handler = new ProducedEnergySensorHandler(accessory, producedEnergyExpose, endpoint);
      accessory.registerServiceHandler(handler);
    } catch (error) {
      accessory.log.warn(
        `Failed to setup produced energy sensor for accessory ${accessory.displayName} on endpoint "${endpoint}": ${error}`
      );
    }
  }
}
