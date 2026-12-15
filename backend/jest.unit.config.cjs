// Quick CI runs unit tests only: no database, no HTTP server, no migrations.
// The suites ignored here need a migrated PostgreSQL and stay in the
// repository; the promotion job in backend-deploy.yml runs every suite,
// these included, against a real database before any deploy.
// Every other spec is a unit test: its database, cache, HTTP and queue
// dependencies are mocked. A suite that needs a real one follows the naming
// convention (.tenancy, .http, .db, .migration); there is no list of exceptions.
const base = require('./package.json').jest;

module.exports = {
  ...base,
  testPathIgnorePatterns: [
    '/node_modules/',
    '\\.tenancy\\.spec\\.ts$',
    '\\.http\\.spec\\.ts$',
    '\\.db\\.spec\\.ts$',
    '\\.migration\\.spec\\.ts$',
  ],
  coverageThreshold: undefined,
};
