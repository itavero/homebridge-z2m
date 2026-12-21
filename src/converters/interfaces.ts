import { Characteristic, Controller, PlatformAccessory, Service } from 'homebridge';
import { BasicLogger } from '../logger';
import { ExposesEntry } from '../z2mModels';

export interface BasicAccessory {
  log: BasicLogger;

  displayName: string;

  /** Underlying Homebridge PlatformAccessory, used for Eve history services. */
  getPlatformAccessory?(): PlatformAccessory;

  getDefaultServiceDisplayName(subType: string | undefined): string;

  getOrAddService(service: Service): Service;

  queueDataForSetAction(data: Record<string, unknown>): void;

  queueKeyForGetAction(key: string | string[]): void;

  registerServiceHandler(handler: ServiceHandler): void;

  isServiceHandlerIdKnown(identifier: string): boolean;

  isExperimentalFeatureEnabled(feature: string): boolean;

  getConverterConfiguration(tag: string): unknown | undefined;

  configureController(controller: Controller): void;

  removeController(controller: Controller): void;
}

export interface ServiceHandler {
  mainCharacteristics: (Characteristic | undefined)[];
  identifier: string;
  getableKeys: string[];
  updateState(state: Record<string, unknown>): void;
  /** Optional cleanup, called when the handler is no longer needed (e.g. accessory removal). */
  remove?(): void;
}

export interface ConverterConfigurationRegistry {
  registerConverterConfiguration(tag: string, validator: (config: unknown, tag: string, logger: BasicLogger | undefined) => boolean): void;
}

export interface ServiceCreator {
  createServicesFromExposes(accessory: BasicAccessory, exposes: ExposesEntry[]): void;
}
