import { defineConfig } from 'vitest/config';
import unitConfig from './vitest.config';

// Deliberately separate from the unit runner. Never invoked by CI or deploy.
export default defineConfig({
  ...unitConfig,
  test: { ...unitConfig.test, include: ['app/routes/slideshow-fixture.int.spec.tsx'] },
});
