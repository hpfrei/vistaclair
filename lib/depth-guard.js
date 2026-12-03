#!/usr/bin/env node
// Spawn-depth guard: a PreToolUse hook that caps agent spawn depth at 1.
//
// The main session may delegate freely; a subagent may not delegate at all, so
// the fan-out cannot multiply (4 -> 4 -> 12). Delivered by the platform's own
// session settings (src/session-isolation.js), never through ~/.claude.
//
// Detection uses the one documented signal: `agent_id` is in the hook payload
// only when the hook fires inside a subagent. Fails OPEN on every error path:
// malformed input, a stdin error, a slow read — a bug here must never wedge a
// tool call.

const SPAWN_TOOLS = new Set(['Agent', 'Task', 'Workflow']);

const REASON =
  'Sub-agent spawning is disabled inside sub-agents. Do not retry this call or ' +
  'route it through another tool. Do the work yourself with the tools you have; ' +
  'if you genuinely cannot cover part of it, return early and say exactly which ' +
  'part, so the parent can decide.';

// The hook's answer for a payload (a JSON string or an object): the deny
// output, or null to allow.
function decide(payload) {
  try {
    const h = typeof payload === 'string' ? JSON.parse(payload) : payload;
    if (!(h && SPAWN_TOOLS.has(h.tool_name) && h.agent_id)) return null;
  } catch {
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: REASON,
    },
  };
}

function main() {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { raw += c; });
  process.stdin.on('error', () => process.exit(0));
  process.stdin.on('end', () => {
    const out = decide(raw);
    if (!out) process.exit(0);
    // Exit once stdout has flushed; process.exit() can truncate a pipe write.
    process.stdout.write(JSON.stringify(out), () => process.exit(0));
  });
  // Safety net: never hang the tool call.
  setTimeout(() => process.exit(0), 3000).unref();
}

if (require.main === module) main();

module.exports = { decide, SPAWN_TOOLS, REASON };
