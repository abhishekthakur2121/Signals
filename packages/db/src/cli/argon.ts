// OWASP-recommended argon2id parameters (m=19 MiB, t=2, p=1). Shared with the web app's auth module.
export const ARGON2_OPTS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;
