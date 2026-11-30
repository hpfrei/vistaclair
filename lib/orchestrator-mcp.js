#!/usr/bin/env node
// Orchestrator MCP Server — the tools of an orchestration run (src/orchestration.js).
// Spawned per-session via --mcp-config (CLI tabs) or options.mcpServers (Agent
// SDK sessions), only for sessions stamped with an orchestration role.
// VISTACLAIR_ORCH_ROLE picks the tool set:
//   orchestrator  launch_cli, cancel_launch, list_workers, resume_worker, close_worker,
//                 stop_worker, end_run, undo_landing, owner_items
//   worker        report
// VISTACLAIR_ORCH_ENGINE=sdk adds SendMessage and ListAgents for both roles: an
// SDK session has Claude Code's own cross-session messaging disabled, and these
// keep its name, so the role cards read the same on both engines.
// Every call goes to the dashboard with the session's instanceId; the dashboard
// re-checks the caller's role, so the env var only decides what is listed.
// An orchestrator's tools/list also asks the dashboard for extra parameters
// (tool-params: `tools` while an add-on tool pack consumes it, src/tool-packs.js;
// launch_cli `host` and `app`, naming the hosts, while a host provider has
// any: remote workers); none, or no answer, lists the schemas as written here.
// Extra tools: the run's own tools (its session method's), listed after these:
// an orchestrator gets them as tool-params `tools`, a worker from method-tool
// without a name; a call of one goes to method-tool { name, args }.

import { fileURLToPath, pathToFileURL } from "url";
import path from "path";
import http from "http";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sdkBase = path.join(__dirname, "..", "mcp-servers", "integrated", "node_modules", "@modelcontextprotocol", "sdk", "dist", "esm");

const dashboardPort = process.env.VISTACLAIR_DASHBOARD_PORT || "3457";
// The session token; else VISTACLAIR_AUTH_TOKEN, which an older server (still
// running while this file is already updated) fills with the owner token and
// reads as the internal header. A current server's session environment never holds the owner token.
const sessionToken = process.env.VISTACLAIR_SESSION_TOKEN || "";
const legacyToken = sessionToken ? "" : (process.env.VISTACLAIR_AUTH_TOKEN || "");
const instanceId = process.env.VISTACLAIR_INSTANCE_ID || "";
const role = process.env.VISTACLAIR_ORCH_ROLE || "";
const engine = process.env.VISTACLAIR_ORCH_ENGINE || "cli";

const ORCHESTRATOR_TOOLS = [
  {
    name: "launch_cli",
    path: "launch",
    description: "Launch a NEW worker CLI session (a visible Claude Code tab) with a self-contained brief, auto-submitted. The worker is told your address and reports back to you. At most the run's worker limit run at once (default 5, set by the owner; list_workers shows it as maxWorkers); a launch beyond that, or one whose `after` workers or queued launches have not finished, is queued and starts by itself when a slot frees (a finished worker whose branch landed and whose worktree is clean may be closed automatically to make room; the result names it as autoClosed). With `closeWhenDone: true` the worker itself is closed by the platform as soon as it is idle, its last report is done, its branch has landed (or had nothing to land, or isolation is none) and its worktree is clean; never while it is blocked, failed, not landed, busy or has a follow-up it has not answered: those you close yourself (close_worker). Unrelated new work goes to a new worker. Returns the worker's address, tab, working directory and branch, and the running workers whose `area` overlaps its own (overlaps, note); or, queued, { queued: true, id, position, waitingFor } (a quiet event names the worker once it starts; cancel_launch drops it).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short task title (becomes part of the worker's address and tab title)" },
        task: { type: "string", description: "The complete brief: goal, files/areas, acceptance criteria, constraints, what is ruled out" },
        cwd: { type: "string", description: "Working directory, inside the run root (default: the run root)" },
        isolation: { type: "string", enum: ["worktree", "none"], description: "worktree: own git worktree and branch; none: share the directory (default: the run's setting)" },
        area: { type: "array", items: { type: "string" }, description: "The repo-relative files, directories or globs (src/**, *.md) this worker will change. Compared with the areas of running workers in the same repo: an overlap does not stop the launch, the result names it" },
        model: { type: "string", description: "The worker's model. Claude (nothing else needed): fable, opus, sonnet or haiku, as for the Agent tool (fable or opus for hard design and coding, sonnet for routine work, haiku for mechanical tasks), or a full claude-… id; default: the dashboard's default model. Or an agy model, a Gemini worker run by agy (Google's Antigravity CLI): neon, argon or hydrogen (each at medium effort; add -low, -medium, -high or -xhigh, e.g. hydrogen-high; argon has no xhigh), flash or flash-low / flash-medium / flash-high, or a full agy id (gemini-4-<neon|argon|hydrogen>-<effort>, gemini-3.8-flash-<effort>, gemini-pro-orchestrator-<neon|g1-pro>). An agy model needs no engine, needs isolation worktree, runs on the owner's Google AI subscription ($0, no Anthropic cost), is capped by that subscription's 5 h quota, never runs on a remote host and has no Claude subagents. claude-* and gpt-* ids on agy are refused. Any other name is refused with the list of valid ones" },
        engine: { type: "string", enum: ["agy"], description: "Optional: agy forces an agy worker (model then defaults to neon). An agy model name already implies it; leave out for a Claude worker" },
        after: { type: "array", items: { type: "string" }, description: "Workers of this run (addresses or ids), or queued launches (the id launch_cli returned for them, e.g. q22), this one waits for: it is queued until each has landed its branch (or had nothing new to land), or, without a worktree, reported done; a queued launch must first start, then land or finish like a worker. A failed, closed, cancelled or not-landed dependency is an event; the launch keeps waiting until cancel_launch" },
        closeWhenDone: { type: "boolean", description: "Close this worker automatically once it is idle, its last report is done, its branch has landed (or it had nothing to land / isolation none) and its worktree is clean. Default false. Never on blocked, failed or not-landed: close those yourself" },
        profile: { type: "string", enum: ["lean", "full"], description: "The worker's start prompt. lean (default): the app's slim worker prompt (no file list, API reference or maintenance block; it reads the .vistaclair/api sidecars on demand). full: the same prompt the orchestrator got: use it for a docs worker (APP.md maintenance) or one that must have the whole API reference inline. Has no effect when the run has no lean prompt" },
        connectors: { type: "boolean", description: "true: keep the claude.ai cloud connectors (e.g. the Claude Docs tools) for this worker. Default false: workers start without them, which saves about 1K tokens per session" },
        skills: { type: "boolean", description: "true: keep skills and slash commands (the Skill tool, e.g. claude-api or a security-review skill). Default false: workers start without the skill listing and Skill tool, which saves about 6K tokens per session; they compact automatically, /compact is not needed" },
      },
      required: ["title", "task"],
    },
  },
  {
    name: "cancel_launch",
    path: "cancel-launch",
    description: "Drop a queued launch (launch_cli returned { queued: true, id }; list_workers lists the queue with each entry's position and what it waits for).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "The queued launch's id (e.g. q3)" },
      },
      required: ["id"],
    },
  },
  {
    name: "list_workers",
    path: "workers",
    description: "List the run: a header (maxWorkers, counts by state, open owner items, undelivered events, the queued launches with what each waits for) and ONE short line per worker it has had, closed ones too (so you can find and resume them): \"address | state | model | last report status: ~100-char summary | [branch X, when not orch/<runId>/<id> |] landing (landed / landing / nothing / NOT LANDED)\". The state carries \"can close\" when it is idle with a done or failed report. That is all you need to follow a run; do not call it for more. For the full entry of a few workers (cwd, brief, TODO progress and the paths of its TODO.md and NOTES.md, which you read to follow a worker rather than message it; cost; SDK context use) pass `detail`: addresses or ids, or \"open\" for every running or paused worker; the result then holds just those entries (`detail`) instead of the lines.",
    compact: true,
    inputSchema: {
      type: "object",
      properties: {
        detail: {
          description: "Full entries for exactly these workers: an array of addresses or ids (e.g. [\"w5\", \"orch-ab12cd-w9-parser\"]), or the word \"open\" (every running or paused worker) or \"all\". Omit it for the short lines",
          anyOf: [{ type: "array", items: { type: "string" } }, { type: "string" }],
        },
      },
    },
  },
  {
    name: "resume_worker",
    path: "resume-worker",
    description: "Bring a paused or stopped worker back. mode \"continue\" resumes its own session (it keeps its context); \"fresh\" starts a new session with the same address and folder, from its original brief and its TODO.md / NOTES.md. For a defect or follow-up in this worker's own deliverable use continue while its context is under ~150k tokens, else fresh; also fresh when its notes and its reported files disagree or it looked confused. A continue whose conversation can no longer be restored starts fresh by itself (the result says so). Works on a closed worker too (it is no longer marked closed), also after end_run: a removed worktree is recreated at the same path and the run is reopened. Counts against the run's worker limit (default 5, set by the owner). Never relaunch a paused worker's task with launch_cli.",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string", description: "The worker's address (or its id, e.g. w2)" },
        mode: { type: "string", enum: ["continue", "fresh"] },
        message: { type: "string", description: "What it should do first" },
      },
      required: ["worker", "mode"],
    },
  },
  {
    name: "close_worker",
    path: "close-worker",
    description: "Close a finished worker you will not reuse: it must be running and idle, whatever its last report (done, failed, update or none); a busy worker is refused (let it go idle, or stop_worker it first). Open TODO rows or a last report that was not done/failed do not stop it; the result notes them. It frees its slot of the run's worker limit (default 5, set by the owner), stays in list_workers as closed with its branch, folder and transcript, and resume_worker (continue or fresh) brings it back. Launch with closeWhenDone to skip this call. Reuse a worker with SendMessage only for a follow-up in the area it just worked on.",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string", description: "The worker's address (or its id, e.g. w2)" },
      },
      required: ["worker"],
    },
  },
  {
    name: "stop_worker",
    path: "stop-worker",
    description: "Stop a BUSY worker that is going the wrong way: its current turn is interrupted, without closing it. It stays running and goes idle, keeping its folder, branch and transcript (list_workers shows turnStopped). Then send it new instructions with SendMessage, or close it with close_worker (a stopped worker may be closed without a done/failed report).",
    inputSchema: {
      type: "object",
      properties: {
        worker: { type: "string", description: "The worker's address (or its id, e.g. w2)" },
        reason: { type: "string", description: "Why it is stopped (kept in the run's events)" },
      },
      required: ["worker"],
    },
  },
  {
    name: "end_run",
    path: "end",
    description: "Finish the run: remove the git worktrees (and branches) of stopped workers whose branches are landed (merged into their base) and that hold no uncommitted changes, and mark the run ended when nothing is left. Every worker keeps its record, folder and conversation: resume_worker still brings it back (its worktree is recreated at the same path, on its branch or a new one from its base), and launch_cli or resume_worker reopens an ended run. Returns what was removed and what was kept, and why (with the files that hold it).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "undo_landing",
    path: "undo-landing",
    description: "Undo a landing: revert its merge commit on the base branch (git revert -m 1), as a new commit; history is never rewritten. Refused, changing nothing, when the owner has uncommitted changes to files the revert touches or the revert conflicts. Name the landing by its merge sha (from the \"landed\" event), or a worker to undo its newest landing. Its branch stays merged in history: to land that work again, revert the revert.",
    inputSchema: {
      type: "object",
      properties: {
        landing: { type: "string", description: "The landing's merge sha (a prefix will do)" },
        worker: { type: "string", description: "Or a worker's address (or id): its newest landing not undone yet" },
      },
    },
  },
];

ORCHESTRATOR_TOOLS.push({
  name: "owner_items",
  path: "owner-items",
  description: "The owner's \"your turn\" checklist for this run: the actions only the owner can do and the decisions waiting on the owner, collected from the workers' reports (report's ownerItems). Keep it right: list it, add an item yourself, resolve one that is done (answer for a decision), drop a stale or duplicate one, reorder the open ones. Only `list` returns the full list (call it once, not after every change); add, resolve, drop and reorder return just what they changed (the item ids) and openCount. resolve and drop take one `id` or several `ids` in one call. Default order: items that block others first, then oldest. The owner ticks, answers or drops items on the dashboard; each answer arrives as an \"owner\" event.",
  compact: true,
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "add", "resolve", "drop", "reorder"], description: "default list" },
      items: {
        type: "array",
        description: "add: the items, { what (required), why, kind: action | decision, options, recommended, key, blocking }",
        items: { type: "object", properties: { what: { type: "string" }, why: { type: "string" }, kind: { type: "string", enum: ["action", "decision"] }, options: { type: "array", items: { type: "string" } }, recommended: { type: "string" }, key: { type: "string" }, blocking: { type: "boolean" } }, required: ["what"] },
      },
      id: { type: "string", description: "resolve / drop: the item's id (o1, o2, …)" },
      ids: { type: "array", items: { type: "string" }, description: "resolve / drop: several items' ids at once (the same answer applies to each); an id that cannot be resolved is reported in errors, the rest are done" },
      answer: { type: "string", description: "resolve: the answer or a note" },
      order: { type: "array", items: { type: "string" }, description: "reorder: the open items' ids, first to last (the rest follow)" },
    },
  },
});

const WORKER_TOOLS = [
  {
    name: "report",
    path: "report",
    description: "Report your status to the orchestrator when you are done, failed, blocked (need a decision or wait on someone) or paused; never to say you started or for progress. A finished task is reported with status exactly \"done\" (a summary saying \"done\" under another status does not count). Only done, failed, blocked and paused are final: there is no \"update\" status, and \"started\" is not a final report. A turn ends only after a done, failed, blocked or paused report in that turn, or a message to the orchestrator.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["done", "failed", "blocked", "paused", "started"], description: "done = the task is finished (exactly \"done\"); failed; blocked (say whom you wait for); paused. \"started\" is not a final report" },
        summary: { type: "string", description: "What happened, in a few sentences" },
        filesChanged: { type: "array", items: { type: "string" } },
        verified: { type: "string", description: "The command you ran and its result, one line; \"none: <why>\" if nothing could be checked" },
        open: { type: "string", description: "What is still open or needs a decision" },
        ownerItems: {
          type: "array",
          description: "What only the OWNER can do or decide (Stop→Start of the server, Build, Make live, Rebuild client, an approval, a choice between options): each goes on the owner's \"your turn\" checklist and you are told when it is done. Never leave it only in prose. The same key (or the same `what`) while still open updates the item instead of adding one.",
          items: {
            type: "object",
            properties: {
              what: { type: "string", description: "The action or the question, one line" },
              why: { type: "string", description: "Why the owner must do it, or what it unblocks" },
              kind: { type: "string", enum: ["action", "decision"], description: "action (default): the owner does something; decision: the owner picks or types an answer" },
              options: { type: "array", items: { type: "string" }, description: "For a decision: the choices" },
              recommended: { type: "string", description: "For a decision: the option you recommend" },
              key: { type: "string", description: "A stable id so a later report updates this item" },
            },
            required: ["what"],
          },
        },
      },
      required: ["status", "summary"],
    },
  },
];

const MESSAGING_TOOLS = [
  {
    name: "SendMessage",
    path: "send-message",
    description: "Send a message to another session of this orchestration run, addressed by its name (the orchestrator's address, or a worker's). It arrives in the recipient's conversation as \"[message from <your name>] …\": a busy recipient reads it after its current tool calls, an idle one starts a turn with it. Returns the recipient's address and how it was delivered.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The recipient's address (ListAgents lists them)" },
        message: { type: "string", description: "The message, self-contained" },
      },
      required: ["to", "message"],
    },
  },
  {
    name: "ListAgents",
    path: "list-agents",
    description: "List the sessions of this orchestration run you can message: your own address, and every member's address, role, state and last report.",
    inputSchema: { type: "object", properties: {} },
  },
];

const roleTools = role === "orchestrator" ? ORCHESTRATOR_TOOLS : role === "worker" ? WORKER_TOOLS : [];
const tools = roleTools.length && (engine === "sdk" || engine === "agy") ? [...roleTools, ...MESSAGING_TOOLS] : roleTools;

const { Server } = await import(pathToFileURL(path.join(sdkBase, "server", "index.js")).href);
const { StdioServerTransport } = await import(pathToFileURL(path.join(sdkBase, "server", "stdio.js")).href);
const types = await import(pathToFileURL(path.join(sdkBase, "types.js")).href);

const server = new Server(
  { name: "orchestrator", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

// The extra tools of the last tools/list, by name.
let extraTools = new Map();

server.setRequestHandler(types.ListToolsRequestSchema, async () => {
  const { params: extra, tools: more } = role === "orchestrator" ? await toolParams()
    : role === "worker" ? { params: {}, tools: await methodTools() } : { params: {}, tools: [] };
  const listed = tools.map(({ name, description, inputSchema }) => ({
    name, description,
    inputSchema: extra[name] ? { ...inputSchema, properties: { ...inputSchema.properties, ...extra[name] } } : inputSchema,
  }));
  extraTools = new Map(more.filter(t => !listed.some(l => l.name === t.name)).map(t => [t.name, t]));
  return { tools: [...listed, ...extraTools.values()] };
});

// A list of well-formed tool definitions, or [].
const toolList = (v) => (Array.isArray(v) ? v : []).filter(t => t && typeof t.name === "string" && t.name
  && t.inputSchema && typeof t.inputSchema === "object").map(({ name, description, inputSchema }) => ({ name, description: String(description || ""), inputSchema }));

// { params: { tool name: { property: schema } }, tools: [extra tool] } from the
// dashboard; empty when it has none or does not answer.
async function toolParams() {
  try {
    const r = await callDashboard("tool-params", {}, 5000);
    if (!r || r.error) return { params: {}, tools: [] };
    return { params: r.params && typeof r.params === "object" ? r.params : {}, tools: toolList(r.tools) };
  } catch {
    return { params: {}, tools: [] };
  }
}

// A worker's extra tools: method-tool without a name lists them.
async function methodTools() {
  try {
    const r = await callDashboard("method-tool", {}, 5000);
    return r && !r.error ? toolList(r.tools) : [];
  } catch {
    return [];
  }
}

server.setRequestHandler(types.CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const tool = tools.find(t => t.name === name);
  if (!tool && extraTools.has(name)) {
    try {
      const result = await callDashboard("method-tool", { name, args: args || {} });
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: !!(result && result.error) };
    } catch (err) {
      return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true };
    }
  }
  if (!tool) {
    return { content: [{ type: "text", text: JSON.stringify({ error: `tool ${name} not found` }) }], isError: true };
  }
  try {
    const result = await callDashboard(tool.path, args || {});
    return {
      content: [{ type: "text", text: JSON.stringify(result.error ? { error: result.error } : result, null, tool.compact ? 0 : 2) }],
      isError: !!result.error,
    };
  } catch (err) {
    return { content: [{ type: "text", text: JSON.stringify({ error: err.message }) }], isError: true };
  }
});

function callDashboard(route, args, timeoutMs = 60000) {
  const body = JSON.stringify({ instanceId, ...args });
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: parseInt(dashboardPort, 10),
      path: `/api/orchestration/${route}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        ...(sessionToken ? { "x-vistaclair-session": sessionToken } : { "X-Vistaclair-Internal": legacyToken }),
      },
    }, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk.toString(); });
      res.on("end", () => {
        try { resolve(JSON.parse(data)); } catch { reject(new Error(`bad response (${res.statusCode})`)); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("dashboard timeout")));
    req.on("error", reject);
    req.end(body);
  });
}

await server.connect(new StdioServerTransport());
