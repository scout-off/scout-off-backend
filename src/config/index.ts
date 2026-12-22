import { z } from 'zod';

const MAX_ALLOWED_ROTATION_GRACE_SECONDS = 30 * 24 * 60 * 60;

const configSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    DATABASE_URL: z.string().min(1),
    JWT_SECRET: z.string().min(1),
    SCOUT_DASHBOARD_SECTION_LIMIT: z.coerce.number().int().min(1).max(50).default(10),
    SCOUT_NOTE_MAX_LENGTH: z.coerce.number().int().min(1).max(20000).default(2000),
    API_KEY_ROTATION_GRACE_DEFAULT_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_ALLOWED_ROTATION_GRACE_SECONDS)
      .default(24 * 60 * 60),
    API_KEY_ROTATION_GRACE_MAX_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(MAX_ALLOWED_ROTATION_GRACE_SECONDS)
      .default(7 * 24 * 60 * 60),
  })
  .refine(
    (cfg) => cfg.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS <= cfg.API_KEY_ROTATION_GRACE_MAX_SECONDS,
    {
      message: 'API_KEY_ROTATION_GRACE_DEFAULT_SECONDS must be less than or equal to API_KEY_ROTATION_GRACE_MAX_SECONDS',
      path: ['API_KEY_ROTATION_GRACE_DEFAULT_SECONDS'],
    },
  );

export type Config = z.infer<typeof configSchema>;

let cachedConfig: Config | null = null;

export function getConfig(): Config {
  if (!cachedConfig) {
    cachedConfig = configSchema.parse(process.env);
  }
  return cachedConfig;
}

export const config = getConfig();
