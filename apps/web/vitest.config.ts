import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Server modules import 'server-only' (a Next.js marker that throws outside React Server Components).
// Tests run them directly, so resolve it the way Next does for server code (the empty module).
export default defineConfig({
  resolve: {
    alias: {
      'server-only': fileURLToPath(new URL('../../node_modules/server-only/empty.js', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
});
