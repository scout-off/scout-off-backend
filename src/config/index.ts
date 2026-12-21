import { z } from 'zod';

const DEFAULT_WEBHOOK_DLQ_MIN_AGE_MS = 10 * 60 * 1000;
const DEFAULT_WEBHOOK_DLQ_STALE_LOCK_MS = 15 * 60 * 1000;
const DEFAULT_WEBHOOK_DLQ_JOB_INTERVAL_MS = 60 * 1000;

const positiveIntFromEnv = (name: string, fallback: number) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number of milliseconds`);
  }
  return Math.floor(parsed);
};

const webhookDlqMinAgeMs = positiveIntFromEnv(
  'WEBHOOK_DLQ_MIN_AGE_MS',
  DEFAULT_WEBHOOK_DLQ_MIN_AGE_MS,
);
const webhookDlqJobIntervalMs = positiveIntFromEnv(
  'WEBHOOK_DLQ_JOB_INTERVAL_MS',
  DEFAULT_WEBHOOK_DLQ_JOB_INTERVAL_MS,
);
const webhookDlqStaleLockMs = positiveIntFromEnv(
  'WEBHOOK_DLQ_STALE_LOCK_MS',
  DEFAULT_WEBHOOK_DLQ_STALE_LOCK_MS,
);

if (webhookDlqStaleLockMs <= webhookDlqJobIntervalMs) {
  throw new Error(
    `WEBHOOK_DLQ_STALE_LOCK_MS (${webhookDlqStaleLockMs}) must be greater than the webhook DLQ job interval (${webhookDlqJobIntervalMs})`,
  );
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  WEBHOOK_DLQ_MIN_AGE_MS: z.coerce.number().int().positive().default(DEFAULT_WEBHOOK_DLQ_MIN_AGE_MS),
  WEBHOOK_DLQ_STALE_LOCK_MS: z.coerce.number().int().positive().default(DEFAULT_WEBHOOK_DLQ_STALE_LOCK_MS),
  WEBHOOK_DLQ_JOB_INTERVAL_MS: z.coerce.number().int().positive().default(DEFAULT_WEBHOOK_DLQ_JOB_INTERVAL_MS),
});

export const config = envSchema.parse({
  NODE_ENV: process.env.NODE_ENV,
  PORT: process.env.PORT,
  WEBHOOK_DLQ_MIN_AGE_MS: webhookDlqMinAgeMs,
  WEBHOOK_DLQ_STALE_LOCK_MS: webhookDlqStaleLockMs,
  WEBHOOK_DLQ_JOB_INTERVAL_MS: webhookDlqJobIntervalMs,
});

export const getWebhookDlqMinAgeMs = (): number =>
  positiveIntFromEnv('WEBHOOK_DLQ_MIN_AGE_MS', DEFAULT_WEBHOOK_DLQ_MIN_AGE_MS);

export const getWebhookDlqStaleLockMs = (): number => {
  const staleLockMs = positiveIntFromEnv(
    'WEBHOOK_DLQ_STALE_LOCK_MS',
    DEFAULT_WEBHOOK_DLQ_STALE_LOCK_MS,
  );
  const jobIntervalMs = positiveIntFromEnv(
    'WEBHOOK_DLQ_JOB_INTERVAL_MS',
    DEFAULT_WEBHOOK_DLQ_JOB_INTERVAL_MS,
  );
  if (staleLockMs <= jobIntervalMs) {
    throw new Error(
      `WEBHOOK_DLQ_STALE_LOCK_MS (${staleLockMs}) must be greater than the webhook DLQ job interval (${jobIntervalMs})`,
    );
  }
  return staleLockMs;
};

export default config;
