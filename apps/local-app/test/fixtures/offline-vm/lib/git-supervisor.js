// Only the first, offline fetch uses this entry point. Keep the real child,
// supervisor and HTTP retries, but advance its clock during the retry sleeps.
const { runGitSupervisor } = require('../../../../../../scripts/lib/git-supervisor.js');

let elapsed = 0;
runGitSupervisor(process.argv.slice(2), {
  now: () => elapsed,
  sleep: async (ms) => {
    elapsed += ms;
  },
  prepareWrite: () => {
    throw new Error('An offline VM must not admit a recovery write');
  },
}).then((code) => {
  process.exitCode = code;
});
