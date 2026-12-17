const projects = ["--selectProjects", "backend-unit", "backend-integration", "ui", "cli-helpers"];
const standard = {
  defaults: [...projects, "e2e", "--workerIdleMemoryLimit=2GB"],
  workers: "75%",
  shared: true,
};
export const scripts = {
  test: standard,
  "test:affected": standard,
  "test:cov": {
    defaults: ["--coverage", ...projects, "--workerIdleMemoryLimit=512MB"],
    workers: "75%",
  },
  "test:cov:full": { defaults: ["--coverage", "--runInBand"] },
  "test:full": { defaults: ["--workerIdleMemoryLimit=512MB"], workers: "50%" },
  "test:lowmem": { defaults: [], workers: "4", allowLowWorkers: true },
  "test:health-report:generate": {
    defaults: [
      ...projects,
      "--coverage",
      "--json",
      "--outputFile=reports/.jest-results.json",
      "--coverageReporters=json-summary",
    ],
  },
};

const workerValue = /^(?:\d+|\d+(?:\.\d+)?%)$/;

export function callerOptions(raw) {
  const options = [];
  const limits = [];
  const normalized = raw.slice(raw[0] === "--" ? 1 : 0);
  for (let i = 0; i < normalized.length; i++) {
    const arg = normalized[i];
    if (arg === "--") {
      options.push(...normalized.slice(i));
      break;
    }
    const match = /^(?:--maxWorkers|--max-workers|-w)(?:=(.*))?$/.exec(arg);
    const attached = arg.startsWith("-w") && workerValue.test(arg.slice(2));
    if (!match && !attached) {
      options.push(arg);
      continue;
    }
    const value = attached ? arg.slice(2) : (match[1] ?? normalized[++i]);
    if (!workerValue.test(value)) throw new Error("Specify --maxWorkers as a count or percentage");
    // Yargs treats -w50% as a cluster of short flags.
    if (attached) normalized[i] = "-w=" + value;
    limits.push({ value, index: options.length });
  }
  return { options, normalized, limits };
}
