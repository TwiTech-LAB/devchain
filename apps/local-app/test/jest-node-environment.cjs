const { TestEnvironment } = require('jest-environment-node');

// Jest loads this module once per worker, outside the individual test files.
// Retain only the migrated bytes. Never keep a spec's callback or connection.
let snapshot;
function copyDatabaseSnapshot(build) {
  snapshot ??= Buffer.from(build());
  return Buffer.from(snapshot);
}

module.exports = class LocalAppNodeEnvironment extends TestEnvironment {
  constructor(config, context) {
    super(config, context);
    // A watch rerun can include edits to the migration files.
    if (!config.globalConfig.watch && !config.globalConfig.watchAll) {
      this.global.copyDatabaseSnapshot = copyDatabaseSnapshot;
    }
  }
};
