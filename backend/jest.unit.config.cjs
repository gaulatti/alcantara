// Quick CI runs unit tests only: no database, no HTTP server, no migrations.
// The suites ignored here need a migrated PostgreSQL and stay in the
// repository; the promotion job in backend-deploy.yml runs every suite,
// these included, against a real database before any deploy.
// A new database suite follows the naming convention (.tenancy, .http, .db,
// .migration) or is listed below.
const base = require('./package.json').jest;

module.exports = {
  ...base,
  testPathIgnorePatterns: [
    '/node_modules/',
    '\\.tenancy\\.spec\\.ts$',
    '\\.http\\.spec\\.ts$',
    '\\.db\\.spec\\.ts$',
    '\\.migration\\.spec\\.ts$',
    // Named outside the convention, but they open a real Prisma connection.
    '/media-analysis/media-analysis-handback\\.spec\\.ts$',
    '/media-assets/media-asset-sync\\.team\\.spec\\.ts$',
    '/media-assets/media-asset-team-gauge\\.service\\.spec\\.ts$',
    '/program/fixed-start-window\\.spec\\.ts$',
    '/radio/radio-scope-preflight\\.service\\.spec\\.ts$',
    '/tenancy/scoped-prisma\\.spec\\.ts$',
    '/webrtc/call-chat\\.service\\.spec\\.ts$',
  ],
  coverageThreshold: undefined,
};
