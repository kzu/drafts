// Appends an hourly sample of the weekly Claude Code and Codex usage to usage/data.js (see usage.html),
// then commits that file alone and pushes it to main, so the published page follows.
export const meta = {
  name: "usage-snapshot",
  title: "Usage snapshot",
  description: "Runs usage/collect.mjs, which appends the weekly usage of Claude Code and Codex to usage/data.js for usage.html, then commits and pushes usage/data.js.",
  whenToUse: "Hourly, from the Usage snapshot automation; by hand to take a sample now.",
  params: {},
};

const r = await tools.shell_command({ command: "node usage/collect.mjs", timeoutMs: 120000 });
if (r.exitCode !== 0) throw new Error(`collect.mjs exited ${r.exitCode}: ${(r.stderr || r.stdout).slice(0, 500)}`);

// `git commit -- <path>` commits that file only, whatever else is staged or changed. A sample that
// cannot be pushed now stays in its local commit and goes with the next push.
const push = await tools.shell_command({
  command: [
    "git commit -q -m 'Usage snapshot' -- usage/data.js",
    "if ($LASTEXITCODE -ne 0) { exit 1 }",
    "git pull -q --rebase --autostash origin main",
    "if ($LASTEXITCODE -ne 0) { exit 2 }",
    "git push -q origin HEAD:main",
  ].join("; "),
  timeoutMs: 120000,
});
if (push.exitCode !== 0) throw new Error(`publishing usage/data.js failed (${push.exitCode}): ${(push.stderr || push.stdout).slice(0, 500)}`);
return r.stdout.trim();
