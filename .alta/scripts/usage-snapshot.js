// Appends an hourly sample of the weekly Claude Code and Codex usage to usage/data.js (see usage.html).
export const meta = {
  name: "usage-snapshot",
  title: "Usage snapshot",
  description: "Runs usage/collect.mjs, which appends the weekly usage of Claude Code and Codex to usage/data.js for usage.html.",
  whenToUse: "Hourly, from the Usage snapshot automation; by hand to take a sample now.",
  params: {},
};

const r = await tools.shell_command({ command: "node usage/collect.mjs", timeoutMs: 120000 });
if (r.exitCode !== 0) throw new Error(`collect.mjs exited ${r.exitCode}: ${(r.stderr || r.stdout).slice(0, 500)}`);
return r.stdout.trim();
