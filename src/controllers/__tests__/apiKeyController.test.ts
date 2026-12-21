import { Request, Response } from 'express';

const mockConfig: Record<string, unknown> = {
  API_KEY_ROTATION_GRACE_DEFAULT_SECONDS: 24 * 60 * 60,
  API_KEY_ROTATION_GRACE_MAX_SECONDS: 7 * 24 * 60 * 60,
};

jest.mock('../../config', () => ({
  __esModule: true,
  default: mockConfig,
  config: mockConfig,
}));

import * as apiKeyController from '../apiKeyController';

describe('API key rotation grace period configuration', () => {
  const originalDefault = mockConfig.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS;
  const originalMax = mockConfig.API_KEY_ROTATION_GRACE_MAX_SECONDS;

  afterEach(() => {
    mockConfig.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS = originalDefault;
    mockConfig.API_KEY_ROTATION_GRACE_MAX_SECONDS = originalMax;
    jest.resetModules();
  });

  it('uses configured default and max grace period values in the rotation schema', () => {
    mockConfig.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS = 3600;
    mockConfig.API_KEY_ROTATION_GRACE_MAX_SECONDS = 7200;

    const controller = require('../apiKeyController');
    const schema = controller.rotationGracePeriodSchema ?? controller.rotateApiKeySchema;

    expect(schema).toBeDefined();
    expect(schema.parse({ gracePeriodSeconds: 3600 })).toEqual({ gracePeriodSeconds: 3600 });
    expect(schema.parse({ gracePeriodSeconds: 7200 })).toEqual({ gracePeriodSeconds: 7200 });
    expect(() => schema.parse({ gracePeriodSeconds: 7201 })).toThrow();
  });

  it('rejects a configured default greater than the configured maximum', () => {
    mockConfig.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS = 7200;
    mockConfig.API_KEY_ROTATION_GRACE_MAX_SECONDS = 3600;

    expect(() => {
      jest.isolateModules(() => {
        require('../apiKeyController');
      });
    }).toThrow();
  });

  it('rejects a configured maximum greater than 30 days', () => {
    mockConfig.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS = 3600;
    mockConfig.API_KEY_ROTATION_GRACE_MAX_SECONDS = 31 * 24 * 60 * 60;

    expect(() => {
      jest.isolateModules(() => {
        require('../apiKeyController');
      });
    }).toThrow();
  });
});
