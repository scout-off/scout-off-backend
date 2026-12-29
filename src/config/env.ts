import { z } from "zod";

const SECONDS_PER_DAY = 24 * 60 * 60;
const MAX_ALLOWED_ROTATION_GRACE_SECONDS = 30 * SECONDS_PER_DAY;

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().url(),
    API_KEY_ROTATION_GRACE_DEFAULT_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(SECONDS_PER_DAY),
    API_KEY_ROTATION_GRACE_MAX_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .max(
        MAX_ALLOWED_ROTATION_GRACE_SECONDS,
        `API_KEY_ROTATION_GRACE_MAX_SECONDS must be at most ${MAX_ALLOWED_ROTATION_GRACE_SECONDS} seconds (30 days)`,
      )
      .default(7 * SECONDS_PER_DAY),
  })
  .superRefine((value, ctx) => {
    if (value.API_KEY_ROTATION_GRACE_DEFAULT_SECONDS > value.API_KEY_ROTATION_GRACE_MAX_SECONDS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["API_KEY_ROTATION_GRACE_DEFAULT_SECONDS"],
        message:
          "API_KEY_ROTATION_GRACE_DEFAULT_SECONDS must be less than or equal to API_KEY_ROTATION_GRACE_MAX_SECONDS",
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function parseEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}

export const env = parseEnv();
