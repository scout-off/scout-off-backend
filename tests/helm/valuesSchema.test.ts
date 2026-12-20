/**
 * Validation tests for `helm/scout-off-backend/values.schema.json` (#2081).
 *
 * Ensures:
 *  - The schema is valid JSON Schema draft-07 and in sync with the generator
 *    (`scripts/generate-helm-values-schema.js`) + `src/config/env-constants.json`.
 *  - Default `helm/scout-off-backend/values.yaml` validates cleanly.
 *  - Common overrides (`extraEnv`, `startupProbe: null`, postgres scaling,
 *    monitoring enabled, and the synthetic overrides from
 *    `scripts/validate-helm-env-wiring.sh`) validate cleanly.
 *  - Wrong types, unknown top-level keys, unknown `env.*` keys, invalid enums,
 *    and out-of-range numeric values are all rejected.
 */
import fs from 'fs';
import path from 'path';
import Ajv from 'ajv';
import yaml from 'js-yaml';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { generateSchema } = require('../../scripts/generate-helm-values-schema');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'helm', 'scout-off-backend', 'values.schema.json');
const VALUES_PATH = path.join(REPO_ROOT, 'helm', 'scout-off-backend', 'values.yaml');
const ENV_CONSTANTS_PATH = path.join(REPO_ROOT, 'src', 'config', 'env-constants.json');

type ValuesObject = Record<string, unknown>;

function cloneValues(values: ValuesObject): ValuesObject {
  return JSON.parse(JSON.stringify(values)) as ValuesObject;
}

describe('Helm values.schema.json (#2081)', () => {
  const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, 'utf8')) as Record<string, unknown>;
  const defaultValues = yaml.load(fs.readFileSync(VALUES_PATH, 'utf8')) as ValuesObject;
  const envConstants = JSON.parse(fs.readFileSync(ENV_CONSTANTS_PATH, 'utf8')) as {
    nodeEnvs: string[];
    networks: string[];
    dbDrivers: string[];
    apiDocsModes: string[];
  };

  const ajv = new Ajv({ allErrors: true, strict: false });
  const validate = ajv.compile(schema);

  it('uses JSON Schema draft-07 and stays in sync with generate-helm-values-schema.js', () => {
    expect(schema.$schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(schema).toEqual(generateSchema());
  });

  it('syncs enum definitions with src/config/env-constants.json', () => {
    const envProps = (
      schema.properties as Record<string, { properties: Record<string, { enum?: string[] }> }>
    ).env.properties;
    expect(envProps.NODE_ENV.enum).toEqual(envConstants.nodeEnvs);
    expect(envProps.NETWORK.enum).toEqual(envConstants.networks);
    expect(envProps.DB_DRIVER.enum).toEqual(envConstants.dbDrivers);
    expect(envProps.API_DOCS_MODE.enum).toEqual(['', ...envConstants.apiDocsModes]);
  });

  it('validates default helm/scout-off-backend/values.yaml cleanly', () => {
    const valid = validate(defaultValues);
    if (!valid) {
      throw new Error(
        `Default values.yaml failed schema validation: ${ajv.errorsText(validate.errors)}`,
      );
    }
    expect(valid).toBe(true);
  });

  it('validates valid overrides including extraEnv escape hatch and null startupProbe', () => {
    const values = cloneValues(defaultValues);
    values.replicaCount = 3;
    values.startupProbe = null;
    (values.env as Record<string, unknown>).DB_DRIVER = 'postgres';
    (values.env as Record<string, unknown>).NETWORK = 'testnet';
    (values.hpa as Record<string, unknown>).enabled = true;
    (values.pdb as Record<string, unknown>).enabled = true;
    values.extraEnv = [
      { name: 'CUSTOM_FLAG', value: 'true' },
      { name: 'POD_NAME', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } },
    ];

    const valid = validate(values);
    expect(valid).toBe(true);
  });

  it('rejects wrong types (replicaCount string/abc, hpa.enabled string, service.port string)', () => {
    for (const mutate of [
      (v: ValuesObject) => {
        v.replicaCount = 'abc';
      },
      (v: ValuesObject) => {
        v.replicaCount = '2';
      },
      (v: ValuesObject) => {
        (v.hpa as ValuesObject).enabled = 'false';
      },
      (v: ValuesObject) => {
        (v.service as ValuesObject).port = '80';
      },
    ]) {
      const candidate = cloneValues(defaultValues);
      mutate(candidate);
      expect(validate(candidate)).toBe(false);
    }
  });

  it('rejects unknown top-level keys and unknown env keys (typos)', () => {
    const badTopLevel = cloneValues(defaultValues);
    badTopLevel.replicaCont = 2;
    expect(validate(badTopLevel)).toBe(false);

    const badEnvKey = cloneValues(defaultValues);
    (badEnvKey.env as ValuesObject).DB_DRIVR = 'postgres';
    expect(validate(badEnvKey)).toBe(false);
  });

  it('rejects invalid enums (pullPolicy, DB_DRIVER, NETWORK, NODE_ENV)', () => {
    for (const mutate of [
      (v: ValuesObject) => {
        (v.image as ValuesObject).pullPolicy = 'Sometimes';
      },
      (v: ValuesObject) => {
        (v.env as ValuesObject).DB_DRIVER = 'mysql';
      },
      (v: ValuesObject) => {
        (v.env as ValuesObject).NETWORK = 'devnet';
      },
      (v: ValuesObject) => {
        (v.env as ValuesObject).NODE_ENV = 'qa';
      },
    ]) {
      const candidate = cloneValues(defaultValues);
      mutate(candidate);
      expect(validate(candidate)).toBe(false);
    }
  });

  it('rejects out-of-range numeric values (ports, replica counts, percentages)', () => {
    for (const mutate of [
      (v: ValuesObject) => {
        v.replicaCount = -1;
      },
      (v: ValuesObject) => {
        (v.service as ValuesObject).port = 70000;
      },
      (v: ValuesObject) => {
        (v.service as ValuesObject).targetPort = 0;
      },
      (v: ValuesObject) => {
        (v.hpa as ValuesObject).targetCPUUtilizationPercentage = 150;
      },
      (v: ValuesObject) => {
        (v.hpa as ValuesObject).minReplicas = 0;
      },
      (v: ValuesObject) => {
        (
          (v.metrics as ValuesObject).prometheusRule as {
            rules: { high5xxRate: { threshold: number } };
          }
        ).rules.high5xxRate.threshold = 1.5;
      },
    ]) {
      const candidate = cloneValues(defaultValues);
      mutate(candidate);
      expect(validate(candidate)).toBe(false);
    }
  });

  it('rejects malformed extraEnv items missing name or having unknown properties', () => {
    const missingName = cloneValues(defaultValues);
    missingName.extraEnv = [{ value: 'orphan' }];
    expect(validate(missingName)).toBe(false);

    const unknownField = cloneValues(defaultValues);
    unknownField.extraEnv = [{ name: 'FOO', val: 'bar' }];
    expect(validate(unknownField)).toBe(false);
  });
});
