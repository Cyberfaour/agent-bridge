#!/usr/bin/env node
// Test stand-in for `claude -p ... --output-format json`. Exits 9 on arguments it doesn't expect.
import { applyHooks, lastLine, openSession, readStdin, record } from './fake-common.mjs';

const argv = process.argv.slice(2);
record('claude', argv);

const bad = (why) => { process.stderr.write(`fake-claude: ${why}\n`); process.exit(9); };
if (process.env.CLAUDECODE) {
  process.stderr.write('Error: Claude Code cannot be launched inside another Claude Code session.\n');
  process.exit(1);
}
if (argv[0] !== '-p' || !argv[1] || argv[1].startsWith('-')) bad('expected -p <prompt> first');

const flags = { allowedTools: [], disallowedTools: [] };
for (let i = 2; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--allowedTools' || a === '--disallowedTools') {
    const key = a.slice(2);
    while (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[key].push(argv[++i]);
  } else if (['--output-format', '--resume', '--permission-mode', '--model'].includes(a)) {
    flags[a.slice(2)] = argv[++i];
  } else if (a === '--strict-mcp-config') {
    flags.strict = true;
  } else {
    bad(`unexpected argument ${a}`);
  }
}
if (flags['output-format'] !== 'json') bad('expected --output-format json');

const input = await readStdin();
const { fail } = await applyHooks(input);
if (fail) {
  console.log(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'simulated claude failure', session_id: flags.resume ?? 'x' }));
  process.exit(1);
}

const session = openSession('claude', flags.resume);
session.state.history.push(lastLine(input));
session.save();
const result = `FAKE-CLAUDE session=${session.id} turn=${session.state.history.length} mode=${flags['permission-mode']} `
  + `strict=${Boolean(flags.strict)} allowed=${JSON.stringify(flags.allowedTools)} disallowed=${JSON.stringify(flags.disallowedTools)} `
  + `resumed=${Boolean(flags.resume)} heard=[${lastLine(input)}] history=[${session.state.history.join(' | ')}]`;
console.log(JSON.stringify({
  type: 'result', subtype: 'success', is_error: false, duration_ms: 5, num_turns: 1, result, session_id: session.id, total_cost_usd: 0.001,
}));
