// Explicit opt-in because the rehearsal needs Docker, prebuilt workspaces and Git history.
const integration = require('../package.json').jest.projects.find(
  (project) => project.displayName === 'backend-integration',
);
module.exports = {
  ...integration,
  rootDir: '../src',
  roots: ['<rootDir>/../test'],
  testMatch: ['**/operator-downgrade.spec.ts'],
};
