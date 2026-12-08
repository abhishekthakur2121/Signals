import type { NextConfig } from 'next';

const config: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  // Standalone output is for the Docker image. `npm run stack` serves with `next start`, which does not support it.
  ...(process.env.SIGNAL_LOCAL_STACK === '1' ? {} : { output: 'standalone' as const }),
  transpilePackages: ['@signal/db', '@signal/engagement'],
  serverExternalPackages: ['@node-rs/argon2', 'postgres'],
  experimental: {
    serverActions: { bodySizeLimit: '1mb' },
  },
  // CSP (with a per-request nonce) is set in middleware.ts; these are the static headers.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        ],
      },
    ];
  },
};

export default config;
