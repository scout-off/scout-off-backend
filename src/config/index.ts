import { z } from 'zod';

const configSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(1),
  SCOUT_DASHBOARD_SECTION_LIMIT: z.coerce.number().int().min(1).max(50).default(10),
  SCOUT_NOTE_MAX_LENGTH: z.coerce.number().int().min(1).max(20000).default(2000),
});

export type Config = z.infer<typeof configSchema>;

let cachedConfig: Config | null = null;

export function getConfig(): Config {
  if (!cachedConfig) {
    cachedConfig = configSchema.parse(process.env);
  }
  return cachedConfig;
}

export const config = getConfig();
