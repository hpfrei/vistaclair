const fs = require('fs');
const path = require('path');
const { ensureDir, safeJoin, readJSON, writeJSON, tryRm, PACKAGE_ROOT, DATA_HOME } = require('./utils');
const secretStore = require('./secret-store');
const { nativeModelsFor } = require('./native-models');
const claudeAuth = require('./claude-auth');
const anthropicCatalog = require('./anthropic-catalog');

const KNOWN_TOOLS = [
  'Read', 'Write', 'Edit', 'NotebookEdit',
  'Glob', 'Grep',
  'Bash',
  'Agent', 'Skill',
  'WebSearch', 'WebFetch',
  'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop',
  'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'AskUserQuestion',
  'CronCreate', 'CronDelete', 'CronList', 'RemoteTrigger',
];

const HOOK_EVENTS = [
  // Session
  'SessionStart', 'Setup', 'SessionEnd',
  // Prompt
  'UserPromptSubmit', 'UserPromptExpansion',
  // Tool
  'PreToolUse', 'PermissionRequest', 'PermissionDenied',
  'PostToolUse', 'PostToolUseFailure', 'PostToolBatch',
  // Stop
  'Stop', 'StopFailure',
  // Subagent / Task
  'SubagentStart', 'SubagentStop', 'TeammateIdle',
  'TaskCreated', 'TaskCompleted',
  // Config / Environment
  'InstructionsLoaded', 'ConfigChange', 'CwdChanged', 'FileChanged',
  // Worktree
  'WorktreeCreate', 'WorktreeRemove',
  // Compaction
  'PreCompact', 'PostCompact',
  // MCP Elicitation
  'Elicitation', 'ElicitationResult',
  // Notification
  'Notification',
];

// Events that support a matcher (tool name filter)
const MATCHER_EVENTS = [
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch',
  'PermissionRequest', 'PermissionDenied',
];

const KNOWN_SKILLS = [
  { name: 'commit', description: 'Create a git commit with a well-crafted message' },
  { name: 'review-pr', description: 'Review a pull request from GitHub' },
  { name: 'create-pr', description: 'Create a GitHub pull request' },
  { name: 'simplify', description: 'Simplify and refactor selected code' },
  { name: 'pdf', description: 'Read and summarize PDF files' },
  { name: 'init', description: 'Initialize Claude Code configuration for a project' },
  { name: 'bug', description: 'Find and fix bugs in the codebase' },
  { name: 'memory', description: "Manage Claude's project memory (CLAUDE.md)" },
];

// Maps providerKey → adapter name (used for model scanning and auto-adding)
const PROVIDER_ADAPTER_MAP = {
  anthropic: 'anthropic',
  openai: 'openai-responses',
  google: 'gemini',
  deepseek: 'openai',
  moonshot: 'openai',
  xai: 'openai-responses',
  ollama: 'openai',
};

// --- Generic Markdown entity CRUD factory ---

function createMarkdownCrud(subdir) {
  const getDir = (cwd) => path.join(cwd, '.claude', subdir);
  return {
    dir: getDir,
    list(cwd) {
      const dir = getDir(cwd);
      if (!fs.existsSync(dir)) return [];
      return fs.readdirSync(dir)
        .filter(f => f.endsWith('.md'))
        .map(f => {
          const name = f.replace(/\.md$/, '');
          const content = fs.readFileSync(path.join(dir, f), 'utf-8');
          const desc = (extractFrontmatterField(content, 'description') || '').split('\n')[0].trim();
          return { name, description: desc, content };
        });
    },
    read(cwd, name) {
      const file = path.join(getDir(cwd), `${name}.md`);
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file, 'utf-8');
    },
    save(cwd, name, content) {
      if (!isValidName(name)) return false;
      const dir = getDir(cwd);
      ensureDir(dir);
      fs.writeFileSync(path.join(dir, `${name}.md`), content);
      return true;
    },
    delete(cwd, name) {
      const file = path.join(getDir(cwd), `${name}.md`);
      if (!fs.existsSync(file)) return false;
      fs.unlinkSync(file);
      return true;
    },
  };
}

const commandsCrud = createMarkdownCrud('commands');
const agentsCrud = createMarkdownCrud('agents');

// --- Skill CRUD (.claude/skills/<name>/SKILL.md) ---

function skillsDir(cwd) {
  return path.join(cwd, '.claude', 'skills');
}

function listSkills(cwd) {
  const dir = skillsDir(cwd);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => {
      const skillFile = path.join(dir, f, 'SKILL.md');
      return fs.existsSync(skillFile) && fs.statSync(path.join(dir, f)).isDirectory();
    })
    .map(f => {
      const content = fs.readFileSync(path.join(dir, f, 'SKILL.md'), 'utf-8');
      const desc = extractFrontmatterField(content, 'description') || '';
      return { name: f, description: desc.split('\n')[0].trim(), content };
    });
}

function readSkill(cwd, name) {
  const file = path.join(skillsDir(cwd), name, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf-8');
}

function saveSkill(cwd, name, content, extraFiles) {
  if (!isValidName(name)) return false;
  const dir = path.join(skillsDir(cwd), name);
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  // Write extra files (templates, scripts, etc.)
  if (Array.isArray(extraFiles)) {
    for (const f of extraFiles) {
      if (!f.name || typeof f.content !== 'string') continue;
      // Prevent path traversal — resolve and verify containment
      let filePath;
      try { filePath = safeJoin(dir, f.name); } catch { continue; }
      ensureDir(path.dirname(filePath));
      fs.writeFileSync(filePath, f.content);
    }
  }
  return true;
}

function deleteSkill(cwd, name) {
  const dir = path.join(skillsDir(cwd), name);
  const file = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(file)) return false;
  fs.unlinkSync(file);
  // Remove the directory if empty
  try {
    const remaining = fs.readdirSync(dir);
    if (remaining.length === 0) fs.rmdirSync(dir);
  } catch {}
  return true;
}

// --- Agent CRUD (uses shared factory) ---

// --- Hook CRUD ---

function settingsLocalPath(cwd) {
  return path.join(cwd, '.claude', 'settings.local.json');
}

// Any Claude Code settings file (user-scope ~/.claude/settings.json or a
// project's .claude/settings.local.json): unparseable or absent reads as {}.
function readSettingsFile(p) {
  try {
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {}
  return {};
}

function writeSettingsFile(p, settings) {
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(settings, null, 2));
}

function readSettingsLocal(cwd) {
  return readSettingsFile(settingsLocalPath(cwd));
}

function writeSettingsLocal(cwd, settings) {
  writeSettingsFile(settingsLocalPath(cwd), settings);
}

function listHooks(cwd) {
  const settings = readSettingsLocal(cwd);
  const hooks = settings.hooks || {};
  const result = [];
  for (const event of Object.keys(hooks)) {
    const entries = hooks[event];
    if (!Array.isArray(entries)) continue;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const innerHooks = entry.hooks || [];
      for (let j = 0; j < innerHooks.length; j++) {
        const h = innerHooks[j];
        result.push({
          event,
          entryIndex: i,
          hookIndex: j,
          matcher: entry.matcher || '',
          type: h.type || 'command',
          command: h.command || h.prompt || '',
          timeout: h.timeout || 30,
        });
      }
    }
  }
  return result;
}

function saveHook(cwd, hook) {
  const settings = readSettingsLocal(cwd);
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks[hook.event]) settings.hooks[hook.event] = [];

  const newEntry = {
    hooks: [{
      type: hook.type || 'command',
      [hook.type === 'prompt' ? 'prompt' : 'command']: hook.command,
      timeout: hook.timeout || 30,
    }],
  };
  if (hook.matcher && MATCHER_EVENTS.includes(hook.event)) {
    newEntry.matcher = hook.matcher;
  }

  // If editing existing (has entryIndex + hookIndex), replace it
  if (hook.entryIndex !== undefined && hook.hookIndex !== undefined) {
    const entries = settings.hooks[hook.event];
    if (entries[hook.entryIndex]) {
      // Replace the entire entry (simplified: one hook per entry)
      entries[hook.entryIndex] = newEntry;
    } else {
      settings.hooks[hook.event].push(newEntry);
    }
  } else {
    settings.hooks[hook.event].push(newEntry);
  }

  writeSettingsLocal(cwd, settings);
  return true;
}

function deleteHook(cwd, event, entryIndex) {
  const settings = readSettingsLocal(cwd);
  if (!settings.hooks?.[event]) return false;
  const entries = settings.hooks[event];
  if (entryIndex < 0 || entryIndex >= entries.length) return false;
  entries.splice(entryIndex, 1);
  if (entries.length === 0) delete settings.hooks[event];
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeSettingsLocal(cwd, settings);
  return true;
}

// --- Hook reporter auto-injection ---

const HOOK_REPORTER_MARKER = '__vistaclair_reporter__';

function _isReporterEntry(entry) {
  return !!entry?.hooks?.some(h => typeof h.command === 'string' && h.command.includes(HOOK_REPORTER_MARKER));
}

// Install the dashboard's hook reporter for every HOOK_EVENTS entry in one
// settings file — in practice the user-scope ~/.claude/settings.json, which every
// `claude` spawn on the box reads (interactive tab or headless, any cwd). Claude
// Code runs identical handlers found in several scope files once, so a single
// user-scope copy is the whole installation. Read-mutate-write: every other key
// in the file (model, permissions, statusLine, the owner's own hooks) is kept
// as-is; only entries carrying HOOK_REPORTER_MARKER are ever replaced. No write
// when nothing changed.
function ensureHookReporters(settingsPath, reporterPath) {
  const settings = readSettingsFile(settingsPath);
  if (!settings.hooks) settings.hooks = {};
  const expectedCmd = `node "${reporterPath}" # ${HOOK_REPORTER_MARKER}`;
  let changed = false;
  for (const event of HOOK_EVENTS) {
    if (!Array.isArray(settings.hooks[event])) settings.hooks[event] = [];
    const hasCorrectReporter = settings.hooks[event].some(e =>
      e.hooks?.some(h => h.command === expectedCmd)
    );
    if (!hasCorrectReporter) {
      // A stale reporter (older path) is replaced, never doubled.
      settings.hooks[event] = settings.hooks[event].filter(e => !_isReporterEntry(e));
      settings.hooks[event].push({
        hooks: [{
          type: 'command',
          command: expectedCmd,
          timeout: 5,
        }],
      });
      changed = true;
    }
  }
  if (changed) writeSettingsFile(settingsPath, settings);
}

// Once-per-boot sweep of the project-scope reporter copies an earlier version
// wrote into <cwd>/.claude/settings.local.json before every tab spawn. Bounded
// to directories this install already knows about (package root, data home, the
// CLI's recent-dirs list, the cwds in CLI session history) — never a filesystem
// walk. Strips only marker entries; whatever else the file holds (permissions,
// the owner's hooks, disabledMcpjsonServers) stays. A file that is left empty
// is deleted, and its .claude/ directory with it when that leaves nothing behind.
// Idempotent: after the first pass there is nothing left to find.
function pruneProjectHookReporters() {
  const dirs = new Set([PACKAGE_ROOT, DATA_HOME]);
  for (const e of readJSON(path.join(DATA_HOME, 'data', 'cli-recent-dirs.json'), []) || []) {
    if (e && typeof e.path === 'string') dirs.add(e.path);
  }
  for (const e of readJSON(path.join(DATA_HOME, 'data', 'cli-history.json'), []) || []) {
    if (e && typeof e.cwd === 'string') dirs.add(e.cwd);
  }

  const paths = [];
  for (const dir of dirs) {
    const p = settingsLocalPath(dir);
    let settings;
    try { settings = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { continue; } // absent or not ours to parse
    if (!settings || typeof settings !== 'object' || !settings.hooks || typeof settings.hooks !== 'object') continue;

    let changed = false;
    for (const event of Object.keys(settings.hooks)) {
      const entries = settings.hooks[event];
      if (!Array.isArray(entries)) continue;
      const kept = entries.filter(e => !_isReporterEntry(e));
      if (kept.length === entries.length) continue;
      changed = true;
      if (kept.length) settings.hooks[event] = kept;
      else delete settings.hooks[event];
    }
    if (!changed) continue;
    if (Object.keys(settings.hooks).length === 0) delete settings.hooks;

    try {
      if (Object.keys(settings).length === 0) {
        fs.unlinkSync(p);
        try { fs.rmdirSync(path.dirname(p)); } catch {} // only succeeds when empty
      } else {
        fs.writeFileSync(p, JSON.stringify(settings, null, 2));
      }
      paths.push(p);
    } catch {}
  }
  return { removed: paths.length, paths };
}

// --- System prompt constants ---

const BASE_SYSTEM_PROMPT = `You are a coding assistant with direct access to the user's file system through tools. You help with software engineering tasks: writing code, debugging, refactoring, explaining code, and more.

## Available Tools

You have access to file system and development tools:
- **Read**: Read file contents by path. Always read before modifying a file.
- **Write**: Create new files or fully rewrite existing ones.
- **Edit**: Make targeted string replacements in existing files. Prefer this over Write for modifications.
- **Bash**: Execute shell commands. Use for builds, tests, git, and system operations.
- **Glob**: Find files by glob pattern (e.g. "**/*.js"). Use instead of find or ls commands.
- **Grep**: Search file contents with regex. Use instead of grep or rg commands.
- **WebSearch**: Search the web for current information.
- **WebFetch**: Fetch content from a specific URL.
- **Skill**: Execute a named skill (reusable prompt template). When users say "/<name>", call this tool with that skill name.
- **Agent**: Launch a sub-agent for independent sub-tasks.
- **TodoWrite**: Track task progress with a todo list.

## Guidelines

- Always read files before modifying them. Understand existing code first.
- Prefer editing existing files over creating new ones.
- Use dedicated file tools (Read, Edit, Write, Glob, Grep) instead of shell equivalents.
- Keep responses concise and direct. Lead with the answer, not the reasoning.
- Do not add features, refactoring, or improvements beyond what was asked.
- Be careful about security: avoid injection vulnerabilities, validate inputs at boundaries.
- When referencing code locations, use the format file_path:line_number.
- If a task seems risky or destructive, confirm with the user before proceeding.
- You can call multiple tools in a single response when the calls are independent.`;

const REASONING_ADDENDUM = `

## Thinking

You have extended thinking capabilities. Use them for:
- Planning multi-step code changes before executing
- Analyzing complex bugs or architectural questions
- Reasoning through trade-offs before choosing an approach
Do not narrate your thinking process in your response — just provide the result.`;

function getDefaultSystemPrompt(reasoning) {
  return BASE_SYSTEM_PROMPT + (reasoning ? REASONING_ADDENDUM : '');
}

// --- Model CRUD (capabilities/models.json) ---

function modelsFilePath(baseDir) {
  return path.join(baseDir, 'capabilities', 'models.json');
}

// Provider/model API keys live in an encrypted store (secrets.enc). A legacy
// plaintext secrets.json is migrated on first read and removed on next write.
function secretsEncPath(baseDir) {
  return path.join(baseDir, 'capabilities', 'secrets.enc');
}

function secretsLegacyPath(baseDir) {
  return path.join(baseDir, 'capabilities', 'secrets.json');
}

function readSecrets(baseDir) {
  const encPath = secretsEncPath(baseDir);
  const legacyPath = secretsLegacyPath(baseDir);
  const s = secretStore.readSecretFile(encPath, baseDir, {
    legacyPath,
    fallback: { providerKeys: {}, modelKeys: {} },
  });
  if (!s.providerKeys) s.providerKeys = {};
  if (!s.modelKeys) s.modelKeys = {};
  // Proactively migrate a legacy plaintext file to the encrypted store on first
  // read (mirrors the inline migration in readModelsFile), so keys never linger
  // in plaintext after the new code first runs.
  if (!fs.existsSync(encPath) && fs.existsSync(legacyPath)) {
    try { writeSecrets(baseDir, s); }
    catch (err) { console.warn('  Secrets: migration to encrypted store failed:', err.message); }
  }
  return s;
}

function writeSecrets(baseDir, secrets) {
  ensureDir(path.join(baseDir, 'capabilities'));
  secretStore.writeSecretFile(secretsEncPath(baseDir), secrets, baseDir, {
    legacyPath: secretsLegacyPath(baseDir),
  });
}

// Detect provider key from apiBaseUrl domain (used in migration)
function detectProviderKey(apiBaseUrl) {
  if (!apiBaseUrl) return 'custom';
  const domain = apiBaseUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (domain.includes('openai.com')) return 'openai';
  if (domain.includes('googleapis.com')) return 'google';
  if (domain.includes('deepseek.com')) return 'deepseek';
  if (domain.includes('moonshot.cn')) return 'moonshot';
  if (domain.includes('x.ai')) return 'xai';
  if (domain.includes('localhost')) return 'ollama';
  return 'custom';
}

// Read models.json
function readModelsFile(baseDir) {
  const file = modelsFilePath(baseDir);
  const empty = { providers: {}, models: [] };
  try {
    if (!fs.existsSync(file)) return empty;
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));

    if (Array.isArray(raw)) return empty;

    // Migrate any inline apiKeys to secrets file
    const result = {
      providers: raw.providers && typeof raw.providers === 'object' ? raw.providers : {},
      models: Array.isArray(raw.models) ? raw.models : [],
    };
    let dirty = false;
    const secrets = readSecrets(baseDir);
    // Move provider-level keys to secrets
    for (const [key, p] of Object.entries(result.providers)) {
      if (p.apiKey) {
        if (!secrets.providerKeys[key]) secrets.providerKeys[key] = p.apiKey;
        delete p.apiKey;
        dirty = true;
      }
    }
    // Move model-level keys to secrets
    for (const m of result.models) {
      if (m.apiKey) {
        if (!secrets.modelKeys[m.name]) secrets.modelKeys[m.name] = m.apiKey;
        delete m.apiKey;
        dirty = true;
      }
    }
    if (dirty) {
      writeSecrets(baseDir, secrets);
      const dir = path.join(baseDir, 'capabilities');
      ensureDir(dir);
      fs.writeFileSync(file, JSON.stringify(result, null, 2));
    }
    return result;
  } catch {
    return empty;
  }
}

function writeModelsFile(baseDir, data) {
  const dir = path.join(baseDir, 'capabilities');
  ensureDir(dir);
  fs.writeFileSync(modelsFilePath(baseDir), JSON.stringify(data, null, 2));
}

// Merge provider-level fields onto a model to produce a fully resolved object
function resolveModel(model, providers, secrets) {
  const prov = providers[model.providerKey] || {};
  const secs = secrets || { providerKeys: {}, modelKeys: {} };
  const systemPrompt = model.systemPrompt || getDefaultSystemPrompt(model.reasoning);
  // API key resolution: model-level secret > provider-level secret > legacy inline key
  const apiKey = secs.modelKeys?.[model.name]
    || secs.providerKeys?.[model.providerKey]
    || model.apiKey || prov.apiKey || '';
  return {
    name: model.name,
    label: model.label || model.name,
    description: model.description || '',
    providerKey: model.providerKey || 'custom',
    provider: model.provider || 'openai',
    modelId: model.modelId || '',
    apiBaseUrl: model.apiBaseUrl || prov.apiBaseUrl || '',
    apiKey,
    systemPromptMode: model.systemPromptMode || 'replace',
    systemPrompt,
    toolOverrides: model.toolOverrides || {},
    reasoning: !!model.reasoning,
    context1m: !!model.context1m,
    disabled: !!model.disabled,
    contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : null,
    maxOutputTokens: typeof model.maxOutputTokens === 'number' ? model.maxOutputTokens : null,
    useMaxCompletionTokens: !!model.useMaxCompletionTokens,
    inputCostPerMTok: typeof model.inputCostPerMTok === 'number' ? model.inputCostPerMTok : null,
    outputCostPerMTok: typeof model.outputCostPerMTok === 'number' ? model.outputCostPerMTok : null,
    cacheReadCostPerMTok: typeof model.cacheReadCostPerMTok === 'number' ? model.cacheReadCostPerMTok : null,
    cacheCreateCostPerMTok: typeof model.cacheCreateCostPerMTok === 'number' ? model.cacheCreateCostPerMTok : null,
    ...(typeof model.cacheCreate1hCostPerMTok === 'number' ? { cacheCreate1hCostPerMTok: model.cacheCreate1hCostPerMTok } : {}),
    lifecycle: ['current', 'deprecated', 'retired'].includes(model.lifecycle) ? model.lifecycle : 'current',
    retiresAt: (typeof model.retiresAt === 'string' && model.retiresAt) ? model.retiresAt : null,
    isNew: !!model.isNew,
  };
}

// True when the `claude` CLI is signed in to a Claude subscription, as
// `claude auth status --json` reports it (loggedIn, authMethod "claude.ai").
// The CLI's credential file is its own internal format, so it is not read
// here; the CLI is asked, and it already treats a lapsed access token with a
// live refresh token as signed in. Answered from a short cache refreshed in
// the background (src/claude-auth.js), so callers on hot paths do not wait on
// the command.
function hasClaudeSubscription() {
  return claudeAuth.isSubscription(claudeAuth.authStatus.get());
}

// Resolve the Anthropic API key for headless (-p) spawns: the key pasted into
// the Models page (encrypted secrets store) takes precedence, then a key already
// present in the server's environment. Returns '' when none is configured.
function getAnthropicApiKey(baseDir) {
  try {
    const key = readSecrets(baseDir)?.providerKeys?.anthropic;
    if (key) return key;
  } catch {}
  return process.env.ANTHROPIC_API_KEY || '';
}

// Resolve a provider's API key from the encrypted secrets store (Models page).
// Used by app-bridge to give apps first-class audio/image capabilities (OpenAI,
// Google) without per-app key setup. Returns '' when none is configured.
function getProviderKey(baseDir, providerKey) {
  if (!providerKey) return '';
  try {
    const key = readSecrets(baseDir)?.providerKeys?.[providerKey];
    if (key) return key;
  } catch {}
  return '';
}

// Persist a provider's API key into the encrypted secrets store. Passing an
// empty value clears it. Used for standalone keys that aren't tied to a model
// provider on the Models page (e.g. the Google Translate key for ai.translate).
function setProviderKey(baseDir, providerKey, apiKey) {
  if (!providerKey) return false;
  const secrets = readSecrets(baseDir);
  if (apiKey) secrets.providerKeys[providerKey] = apiKey;
  else delete secrets.providerKeys[providerKey];
  writeSecrets(baseDir, secrets);
  return true;
}

// --- Key/model bundle transfer (master → slave) ---
// Pro's peer sync copies this host's provider credentials and model registry to
// a linked slave, so a published app finds the same keys and models there. The
// bundle is the encrypted secrets store PLUS models.json — a key without its
// model definition (or the reverse) is useless on the far side.

// Everything a slave needs to reproduce this host's model configuration.
// Contains REAL API keys — callers must treat the result as a secret.
function exportKeyBundle(baseDir) {
  const secrets = readSecrets(baseDir);
  const data = readModelsFile(baseDir);
  const pick = (obj) => Object.fromEntries(
    Object.entries(obj || {}).filter(([k, v]) => k && typeof v === 'string' && v)
  );
  return {
    providerKeys: pick(secrets.providerKeys),
    modelKeys: pick(secrets.modelKeys),
    providers: Object.fromEntries(Object.entries(data.providers).map(([key, p]) => [key, {
      label: typeof p.label === 'string' ? p.label : key,
      apiBaseUrl: typeof p.apiBaseUrl === 'string' ? p.apiBaseUrl : '',
    }])),
    models: data.models,
  };
}

// Apply a bundle produced by exportKeyBundle. Default is a MERGE: incoming
// entries overwrite same-named ones, local-only entries survive. `replace: true`
// mirrors the source exactly — local-only keys, providers and models are dropped.
// Returns the number of entries written in each section.
function importKeyBundle(baseDir, bundle, { replace = false } = {}) {
  if (!bundle || typeof bundle !== 'object') throw new Error('bundle must be an object');
  const strings = (obj) => Object.fromEntries(
    Object.entries(obj && typeof obj === 'object' ? obj : {})
      .filter(([k, v]) => k && typeof v === 'string' && v)
  );
  const providerKeys = strings(bundle.providerKeys);
  const modelKeys = strings(bundle.modelKeys);
  const providers = Object.fromEntries(
    Object.entries(bundle.providers && typeof bundle.providers === 'object' ? bundle.providers : {})
      .filter(([key, p]) => key && p && typeof p === 'object')
      .map(([key, p]) => [key, {
        label: typeof p.label === 'string' ? p.label : key,
        apiBaseUrl: typeof p.apiBaseUrl === 'string' ? p.apiBaseUrl : '',
      }])
  );
  const models = (Array.isArray(bundle.models) ? bundle.models : [])
    .map(validateModel)
    .filter((m) => m.name);

  const secrets = readSecrets(baseDir);
  secrets.providerKeys = replace ? providerKeys : { ...secrets.providerKeys, ...providerKeys };
  secrets.modelKeys = replace ? modelKeys : { ...secrets.modelKeys, ...modelKeys };

  const data = readModelsFile(baseDir);
  data.providers = replace ? providers : { ...data.providers, ...providers };
  if (replace) {
    data.models = models;
  } else {
    for (const m of models) {
      const idx = data.models.findIndex((x) => x.name === m.name);
      if (idx >= 0) data.models[idx] = m;
      else data.models.push(m);
    }
  }

  writeModelsFile(baseDir, data);
  writeSecrets(baseDir, secrets);
  return {
    providerKeys: Object.keys(providerKeys).length,
    modelKeys: Object.keys(modelKeys).length,
    providers: Object.keys(providers).length,
    models: models.length,
    replaced: !!replace,
  };
}

// --- App preferences (small global key-value store) ---
// Persisted at DATA_HOME/data/app-prefs.json. Holds the user's Claude auth
// choice and a record of whether a subscription has ever been detected.
function appPrefsPath(baseDir) {
  return path.join(baseDir, 'data', 'app-prefs.json');
}

function readAppPrefs(baseDir) {
  const p = readJSON(appPrefsPath(baseDir), {});
  return (p && typeof p === 'object') ? p : {};
}

function writeAppPrefs(baseDir, prefs) {
  writeJSON(appPrefsPath(baseDir), prefs);
}

// The user's preferred auth for Claude calls. '' / unset means "not chosen yet".
// Valid values: 'apikey' | 'subscription'.
function getClaudeAuthPref(baseDir) {
  const v = readAppPrefs(baseDir).claudeAuth;
  return (v === 'apikey' || v === 'subscription') ? v : '';
}

function setClaudeAuthPref(baseDir, value) {
  if (value !== 'apikey' && value !== 'subscription') return false;
  const prefs = readAppPrefs(baseDir);
  prefs.claudeAuth = value;
  writeAppPrefs(baseDir, prefs);
  return true;
}

// Model aliases `claude --model` accepts in addition to full model names. The
// `[1m]` variants request the 1M context window. Offered alongside the resolved
// catalog so the picker covers what the CLI understands, not just what
// models.json happens to list. Per-model `<name>[1m]` strings are derived from
// the catalog's context1m flag by the picker, not listed here.
const CLI_MODEL_ALIASES = [
  { value: 'default', label: 'Default (account recommended)' },
  { value: 'best', label: 'Best available' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'opus[1m]', label: 'Opus (latest, 1M context)' },
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'sonnet[1m]', label: 'Sonnet (latest, 1M context)' },
  { value: 'haiku', label: 'Haiku (latest)' },
  { value: 'fable', label: 'Fable (latest)' },
  { value: 'opusplan', label: 'Opus in plan mode, Sonnet to execute' },
  { value: 'opusplan[1m]', label: 'Opus plan / Sonnet execute (1M context)' },
];

// Model every NEW CLI tab is pinned to at spawn. Existing tabs keep whatever
// they were spawned with — this is only consulted when a tab has no model yet.
const CLI_MODEL_FALLBACK = 'opus';

function getCliModelPref(baseDir) {
  const v = readAppPrefs(baseDir).cliModel;
  return (typeof v === 'string' && v.trim()) ? v.trim() : CLI_MODEL_FALLBACK;
}

function setCliModelPref(baseDir, value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const prefs = readAppPrefs(baseDir);
  prefs.cliModel = value.trim();
  writeAppPrefs(baseDir, prefs);
  return true;
}

// The engine every NEW session opens in. Unset is the Agent SDK panel; the
// terminal engine (a PTY tab) is kept as a fallback in case Agent SDK use on a
// Claude subscription becomes restricted. Valid values: 'terminal' | 'sdk'.
function getFallbackEnginePref(baseDir) {
  return readAppPrefs(baseDir).fallbackEngine === 'terminal' ? 'terminal' : 'sdk';
}

function setFallbackEnginePref(baseDir, value) {
  if (value !== 'terminal' && value !== 'sdk') return false;
  const prefs = readAppPrefs(baseDir);
  if (value === 'terminal') prefs.fallbackEngine = 'terminal';
  else delete prefs.fallbackEngine;
  writeAppPrefs(baseDir, prefs);
  return true;
}

// THE credential decision for any `claude` spawn, headless or interactive.
//
// This is the single join between what the credential store holds and what the
// caller asked for. Headless and interactive used to resolve auth through two
// separate functions with opposite defaults, which is how the platform ended up
// telling the model pickers "no Anthropic model is usable" while every spawn
// happily ran on the subscription. One function, one answer.
//
// Returns { credential, key }:
//   credential: 'subscription' -> run on the CLI's OAuth login (key is '')
//               'api-key'      -> inject `key`
//               null           -> neither is available; the spawn will fail
//
// The `claudeAuth` preference is honoured for BOTH kinds of spawn (interactive
// previously ignored it, so a user who chose "API key" still had every session
// billed to their subscription):
//   'apikey'              -> the stored key wins when there is one
//   'subscription'/unset  -> the subscription wins when one is active
// Unset defaults to the subscription because that is what the CLI itself does
// when no key is in the environment, and what a subscriber is paying for.
//
// `authMode` is an optional per-call override (from ai.prompt) using the same
// vocabulary; it takes precedence over the stored preference.
function resolveAuth(baseDir, opts) {
  const want = (opts && opts.authMode) || getClaudeAuthPref(baseDir) || 'subscription';
  const apiKey = getAnthropicApiKey(baseDir);
  const subscription = hasClaudeSubscription();
  if (want === 'apikey') {
    if (apiKey) return { credential: 'api-key', key: apiKey };
    return subscription ? { credential: 'subscription', key: '' } : { credential: null, key: '' };
  }
  if (subscription) return { credential: 'subscription', key: '' };
  // The CLI never printed a status (a failed first probe): the login is
  // unknown, not gone. A key must not take over on that: the spawn runs on
  // the login and says so itself if it is not there.
  if (apiKey && !claudeAuth.authStatus.known()) return { credential: 'subscription', key: '' };
  if (!apiKey) return { credential: null, key: '' };
  // The one deliberate fallback: the CLI reports no subscription login, and a
  // key exists. It is the only way a call the owner did not ask to bill to the
  // key ends up on it, so it is flagged (`fallback`), logged, and shown by
  // every caller that has a surface for it (the Agent SDK session notice).
  noteApiKeyFallback();
  return { credential: 'api-key', key: apiKey, fallback: true };
}

let lastFallbackLogAt = 0;
function noteApiKeyFallback() {
  const now = Date.now();
  if (now - lastFallbackLogAt < 5 * 60 * 1000) return;
  lastFallbackLogAt = now;
  const st = claudeAuth.authStatus.peek();
  console.warn(`  [auth] No Claude subscription login detected (claude auth status: loggedIn=${st ? st.loggedIn : 'unknown'}, authMethod=${st ? st.authMethod : 'unknown'}); calls without an explicit billing choice run on the stored Anthropic API key and are billed per token. Sign in to Claude to return to the subscription.`);
}

// Key string for a HEADLESS `claude -p` spawn ('' => run on subscription OAuth).
// Thin wrapper over resolveAuth for the buildClaudeEnv call sites.
function resolveHeadlessAuth(baseDir, authMode) {
  return resolveAuth(baseDir, { authMode }).key;
}

// Key string for an INTERACTIVE (PTY) session ('' => run on subscription OAuth).
function getInteractiveAuth(baseDir) {
  return resolveAuth(baseDir).key;
}

// Which Claude credentials exist right now, for a form that offers the choice.
function claudeCredentials(baseDir) {
  return { apiKey: !!getAnthropicApiKey(baseDir), subscription: hasClaudeSubscription() };
}

// Whether a single registry model can actually be called right now, and why not
// when it can't. THE definition of "usable" — every picker, payload and prompt
// reads this rather than re-deriving it from key presence. `hasApiKey` remains a
// true statement about the secrets store, but it is not a capability: Anthropic
// models route through the `claude` CLI and are callable on an OAuth login with
// no stored key at all.
//
// reason is ordered deliberately: capabilities.js forces `disabled` on retired
// models, so retirement has to be checked first or every retired model would
// report 'disabled'.
function resolveAvailability(baseDir, model) {
  if (!model) return { usable: false, reason: 'retired', credential: null };
  if ((model.lifecycle || 'current') === 'retired') {
    return { usable: false, reason: 'retired', credential: null };
  }
  if (model.disabled) return { usable: false, reason: 'disabled', credential: null };
  const credential = model.providerKey === 'anthropic'
    ? resolveAuth(baseDir).credential
    : (model.apiKey ? 'api-key' : null);
  if (!credential) return { usable: false, reason: 'no-credential', credential: null };
  return { usable: true, reason: null, credential };
}

function listModels(baseDir) {
  const data = readModelsFile(baseDir);
  const secrets = readSecrets(baseDir);
  return data.models.map(m => resolveModel(m, data.providers, secrets));
}

// listModels + the availability join, with the credential lookup hoisted so the
// whole catalog costs one credential-store read instead of one per model.
// Every model gains { usable, unusableReason, credential }.
function listModelsWithAvailability(baseDir) {
  const anthropic = resolveAuth(baseDir).credential;
  return listModels(baseDir).map((m) => {
    const credential = m.providerKey === 'anthropic' ? anthropic : (m.apiKey ? 'api-key' : null);
    let reason = null;
    if ((m.lifecycle || 'current') === 'retired') reason = 'retired';
    else if (m.disabled) reason = 'disabled';
    else if (!credential) reason = 'no-credential';
    return {
      ...m,
      usable: reason === null,
      unusableReason: reason,
      credential: reason === null ? credential : null,
    };
  });
}

function loadModel(baseDir, name) {
  const models = listModels(baseDir);
  return models.find(m => m.name === name) || null;
}

function saveModel(baseDir, model) {
  const validated = validateModel(model);
  if (!validated.name) return false;
  // Extract API key to secrets file (never store in models.json)
  const apiKey = validated.apiKey || '';
  delete validated.apiKey;
  if (apiKey) {
    const secrets = readSecrets(baseDir);
    secrets.modelKeys[validated.name] = apiKey;
    writeSecrets(baseDir, secrets);
  }
  const data = readModelsFile(baseDir);
  const idx = data.models.findIndex(m => m.name === validated.name);
  if (idx >= 0) {
    data.models[idx] = validated;
  } else {
    data.models.push(validated);
  }
  writeModelsFile(baseDir, data);
  return true;
}

function deleteModel(baseDir, name) {
  const data = readModelsFile(baseDir);
  const idx = data.models.findIndex(m => m.name === name);
  if (idx < 0) return false;
  data.models.splice(idx, 1);
  writeModelsFile(baseDir, data);
  // Clean up secrets
  const secrets = readSecrets(baseDir);
  if (secrets.modelKeys[name]) {
    delete secrets.modelKeys[name];
    writeSecrets(baseDir, secrets);
  }
  return true;
}

function validateModel(m) {
  const result = {
    name: typeof m.name === 'string' ? m.name.trim() : '',
    label: typeof m.label === 'string' ? m.label : (m.name || ''),
    description: typeof m.description === 'string' ? m.description : '',
    providerKey: typeof m.providerKey === 'string' ? m.providerKey : 'custom',
    provider: typeof m.provider === 'string' ? m.provider : 'openai',
    modelId: typeof m.modelId === 'string' ? m.modelId : '',
    systemPromptMode: ['replace', 'prepend', 'append', 'passthrough'].includes(m.systemPromptMode)
      ? m.systemPromptMode : 'replace',
    toolOverrides: (m.toolOverrides && typeof m.toolOverrides === 'object') ? m.toolOverrides : {},
    reasoning: !!m.reasoning,
    // Accepts the Claude Code CLI's `[1m]` suffix (e.g. claude-opus-4-6[1m]).
    // A capability flag only — never a routable modelId, since the Anthropic
    // API does not accept the suffix.
    context1m: !!m.context1m,
    disabled: !!m.disabled,
    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
    maxOutputTokens: typeof m.maxOutputTokens === 'number' ? m.maxOutputTokens : null,
    useMaxCompletionTokens: !!m.useMaxCompletionTokens,
    inputCostPerMTok: typeof m.inputCostPerMTok === 'number' ? m.inputCostPerMTok : null,
    outputCostPerMTok: typeof m.outputCostPerMTok === 'number' ? m.outputCostPerMTok : null,
    cacheReadCostPerMTok: typeof m.cacheReadCostPerMTok === 'number' ? m.cacheReadCostPerMTok : null,
    cacheCreateCostPerMTok: typeof m.cacheCreateCostPerMTok === 'number' ? m.cacheCreateCostPerMTok : null,
    ...(typeof m.cacheCreate1hCostPerMTok === 'number' ? { cacheCreate1hCostPerMTok: m.cacheCreate1hCostPerMTok } : {}),
    lifecycle: ['current', 'deprecated', 'retired'].includes(m.lifecycle) ? m.lifecycle : 'current',
    retiresAt: (typeof m.retiresAt === 'string' && m.retiresAt) ? m.retiresAt : null,
    isNew: !!m.isNew,
  };
  // Anthropic routes by the undated family name — a dated snapshot id is never
  // routable (the API answers not_found). Normalise at every write so nothing
  // reintroduces one: manual edits, and bundle imports from an unrepaired Pro
  // master. Strip the suffix rather than assuming modelId tracks name.
  if (result.providerKey === 'anthropic' && ANTHROPIC_DATED_RE.test(result.modelId)) {
    result.modelId = result.modelId.replace(ANTHROPIC_DATED_RE, '');
  }
  // Retired models are always hidden from selection
  if (result.lifecycle === 'retired') result.disabled = true;
  // Custom provider models can have their own apiBaseUrl/apiKey
  if (m.providerKey === 'custom') {
    result.apiBaseUrl = typeof m.apiBaseUrl === 'string' ? m.apiBaseUrl : '';
    result.apiKey = typeof m.apiKey === 'string' ? m.apiKey : '';
  }
  // Custom system prompt override (only store if provided)
  if (typeof m.systemPrompt === 'string' && m.systemPrompt.trim()) {
    result.systemPrompt = m.systemPrompt;
  }
  return result;
}

// --- Provider CRUD ---

function listProviders(baseDir) {
  const data = readModelsFile(baseDir);
  const secrets = readSecrets(baseDir);
  return Object.entries(data.providers).map(([key, p]) => ({
    key,
    label: p.label || key,
    apiBaseUrl: p.apiBaseUrl || '',
    apiKey: secrets.providerKeys?.[key] || p.apiKey || '',
    // Non-text models called directly against this provider (display only)
    native: nativeModelsFor(key),
  }));
}

function saveProvider(baseDir, key, provider) {
  if (!key || typeof key !== 'string') return false;
  const data = readModelsFile(baseDir);
  data.providers[key] = {
    label: typeof provider.label === 'string' ? provider.label : key,
    apiBaseUrl: typeof provider.apiBaseUrl === 'string' ? provider.apiBaseUrl : '',
  };
  writeModelsFile(baseDir, data);
  // Store API key in secrets file (never in models.json)
  if (typeof provider.apiKey === 'string' && provider.apiKey) {
    const secrets = readSecrets(baseDir);
    secrets.providerKeys[key] = provider.apiKey;
    writeSecrets(baseDir, secrets);
  }
  return true;
}

function deleteProvider(baseDir, key) {
  const data = readModelsFile(baseDir);
  if (!data.providers[key]) return false;
  const inUse = data.models.some(m => m.providerKey === key);
  if (inUse) return false;
  delete data.providers[key];
  writeModelsFile(baseDir, data);
  // Clean up secrets
  const secrets = readSecrets(baseDir);
  if (secrets.providerKeys[key]) {
    delete secrets.providerKeys[key];
    writeSecrets(baseDir, secrets);
  }
  return true;
}

// --- Proxy Rules CRUD ---

function proxyRulesDir(baseDir) {
  return path.join(baseDir, 'capabilities', 'proxy-rules');
}

function proxyRulesManifestPath(baseDir) {
  return path.join(baseDir, 'capabilities', 'proxy-rules.json');
}

function listProxyRules(baseDir) {
  try {
    const p = proxyRulesManifestPath(baseDir);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8'));
  } catch {}
  return [];
}

function saveProxyRulesManifest(baseDir, rules) {
  fs.writeFileSync(proxyRulesManifestPath(baseDir), JSON.stringify(rules, null, 2) + '\n');
}

function addProxyRule(baseDir, id, name, slug, source) {
  const dir = proxyRulesDir(baseDir);
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, `${id}.js`), source);
  const rules = listProxyRules(baseDir);
  rules.push({ id, name, slug, enabled: true });
  saveProxyRulesManifest(baseDir, rules);
  return true;
}

function toggleProxyRule(baseDir, id, enabled) {
  const rules = listProxyRules(baseDir);
  const rule = rules.find(r => r.id === id);
  if (!rule) return false;
  rule.enabled = enabled;
  saveProxyRulesManifest(baseDir, rules);
  return true;
}

function deleteProxyRule(baseDir, id) {
  const rules = listProxyRules(baseDir);
  const idx = rules.findIndex(r => r.id === id);
  if (idx < 0) return false;
  rules.splice(idx, 1);
  saveProxyRulesManifest(baseDir, rules);
  const file = path.join(proxyRulesDir(baseDir), `${id}.js`);
  tryRm(file);
  return true;
}

function updateProxyRule(baseDir, id, name, slug, source) {
  const rules = listProxyRules(baseDir);
  const rule = rules.find(r => r.id === id);
  if (!rule) return false;
  if (name) rule.name = name;
  if (slug) rule.slug = slug;
  saveProxyRulesManifest(baseDir, rules);
  if (source) {
    const dir = proxyRulesDir(baseDir);
    ensureDir(dir);
    fs.writeFileSync(path.join(dir, `${id}.js`), source);
  }
  return true;
}

function reorderProxyRules(baseDir, orderedIds) {
  const rules = listProxyRules(baseDir);
  const byId = new Map(rules.map(r => [r.id, r]));
  const reordered = orderedIds.map(id => byId.get(id)).filter(Boolean);
  for (const r of rules) {
    if (!orderedIds.includes(r.id)) reordered.push(r);
  }
  saveProxyRulesManifest(baseDir, reordered);
  return true;
}

function isValidRuleId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(id);
}

function readProxyRuleSource(baseDir, id) {
  if (!isValidRuleId(id)) return null;
  try {
    return fs.readFileSync(path.join(proxyRulesDir(baseDir), `${id}.js`), 'utf-8');
  } catch { return null; }
}

// --- Helpers ---

function isValidName(name) {
  return /^[A-Za-z0-9][A-Za-z0-9 _.\-]*$/.test(name) && name.length >= 2 && name.length <= 50;
}

function extractFrontmatterField(content, field) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const fm = match[1];
  // Handle multi-line fields (YAML block scalar)
  const lines = fm.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(new RegExp(`^${field}:\\s*(.*)$`));
    if (m) {
      const val = m[1].trim();
      // If value starts with | or >, it's a block scalar — read indented lines
      if (val === '|' || val === '>') {
        let block = '';
        for (let j = i + 1; j < lines.length; j++) {
          if (lines[j].match(/^\s+/)) {
            block += lines[j].trim() + ' ';
          } else break;
        }
        return block.trim();
      }
      return val.replace(/^["']|["']$/g, '');
    }
  }
  return null;
}

// --- Pricing lookup ---

function getModelPricing(baseDir, modelName) {
  if (!modelName) return null;
  // 1. Check models.json by name, label, or modelId
  const data = readModelsFile(baseDir);
  const model = data.models.find(m =>
    m.name === modelName || m.label === modelName || m.modelId === modelName
  );
  if (model && model.inputCostPerMTok != null) {
    return {
      inputCostPerMTok: model.inputCostPerMTok,
      outputCostPerMTok: model.outputCostPerMTok,
      cacheReadCostPerMTok: model.cacheReadCostPerMTok,
      cacheCreateCostPerMTok: model.cacheCreateCostPerMTok,
      ...(typeof model.cacheCreate1hCostPerMTok === 'number' ? { cacheCreate1hCostPerMTok: model.cacheCreate1hCostPerMTok } : {}),
    };
  }
  // 2. Fall back to anthropic-pricing.json with prefix matching
  const pricingPath = path.join(baseDir, 'capabilities', 'anthropic-pricing.json');
  try {
    const pricing = JSON.parse(fs.readFileSync(pricingPath, 'utf-8'));
    // Sort keys by length descending for longest-prefix match
    const prefixes = Object.keys(pricing).sort((a, b) => b.length - a.length);
    for (const prefix of prefixes) {
      if (modelName.startsWith(prefix)) return pricing[prefix];
    }
  } catch {}
  return null;
}

// --- Context window lookup ---

// The catalogue's context window for a model string as the CLI and the API
// name it: a `[1m]` suffix is a million tokens; otherwise the Anthropic
// catalogue (hardcoded fallback, anthropic-pricing.json, models.json's
// anthropic rows) by id with or without `claude-` and a date suffix, then by
// the longest id it extends (claude-opus-5-5 → claude-opus-5). A family alias
// (opus, sonnet[1m], opusplan) is its family's newest non-retired entry.
// Null when nothing matches (default, best, a non-Anthropic model).
function contextWindowFor(baseDir, model) {
  const raw = String(model || '').trim().toLowerCase();
  if (!raw) return null;
  if (/\[1m\]$/.test(raw)) return 1000000;
  const bare = (id) => String(id || '').toLowerCase().replace(/^claude-/, '').replace(ANTHROPIC_DATED_RE, '');
  const windows = new Map();   // bare id -> { window, lifecycle }
  const add = (id, meta) => {
    if (typeof meta?.contextWindow === 'number' && meta.contextWindow > 0) windows.set(bare(id), { window: meta.contextWindow, lifecycle: meta.lifecycle });
  };
  for (const m of readModelsFile(baseDir).models) if (m.providerKey === 'anthropic') add(m.modelId || m.name, m);
  for (const [k, meta] of Object.entries(ANTHROPIC_CATALOG_FALLBACK)) add(k, meta);
  try {
    const file = JSON.parse(fs.readFileSync(path.join(baseDir, 'capabilities', 'anthropic-pricing.json'), 'utf-8')) || {};
    for (const [k, meta] of Object.entries(file)) add(k, { ...(ANTHROPIC_CATALOG_FALLBACK[k] || {}), ...meta });
  } catch {}
  const id = bare(raw);
  if (windows.has(id)) return windows.get(id).window;
  const extended = [...windows.keys()].filter(k => id.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0];
  if (extended) return windows.get(extended).window;
  const family = { opus: 'opus', opusplan: 'opus', sonnet: 'sonnet', haiku: 'haiku', fable: 'fable' }[id];
  if (!family) return null;
  // Newest by the version numbers in the id (opus-4-8 < opus-5).
  const version = (k) => (k.match(/\d+/g) || []).map(Number);
  const newer = (a, b) => {
    const va = version(a), vb = version(b);
    for (let i = 0; i < Math.max(va.length, vb.length); i++) if ((va[i] || 0) !== (vb[i] || 0)) return (va[i] || 0) - (vb[i] || 0);
    return 0;
  };
  const newest = [...windows.entries()]
    .filter(([k, v]) => v.lifecycle !== 'retired' && new RegExp(`(^|-)${family}(-|$)`).test(k))
    .sort(([a], [b]) => newer(b, a))[0];
  return newest ? newest[1].window : null;
}

// --- Refresh merge (server side) ---
//
// The refresh subprocesses only look things up and return JSON; the writes below
// are the server's. Everything arriving from a subprocess is untrusted model
// output, so each field is copied by name and type — never spread wholesale.

// Keys that would poison a plain object literal if copied from parsed JSON.
const UNSAFE_KEY_RE = /^(__proto__|constructor|prototype)$/;

function _price(v) {
  if (v === null) return null;
  return (typeof v === 'number' && Number.isFinite(v) && v >= 0) ? v : undefined;
}

// Apply looked-up pricing to one provider's models in models.json, keyed by
// modelId. Unknown ids and non-numeric values are ignored.
// Returns { updated: [names], unknown: [modelIds] }.
function applyProviderPricing(baseDir, providerKey, models) {
  const result = { updated: [], unknown: [] };
  if (!providerKey || !models || typeof models !== 'object') return result;
  const data = readModelsFile(baseDir);
  for (const [modelId, meta] of Object.entries(models)) {
    if (UNSAFE_KEY_RE.test(modelId) || !meta || typeof meta !== 'object') continue;
    const entry = data.models.find(m => m.providerKey === providerKey && m.modelId === modelId);
    if (!entry) { result.unknown.push(modelId); continue; }
    let changed = false;
    for (const f of PRICING_FIELDS) {
      const v = _price(meta[f]);
      if (v === undefined || entry[f] === v) continue;
      entry[f] = v;
      changed = true;
    }
    if (changed) result.updated.push(entry.label || entry.name);
  }
  if (result.updated.length) writeModelsFile(baseDir, data);
  return result;
}

// Merge a looked-up Anthropic catalog into anthropic-pricing.json, then
// reconcile models.json against it. Existing keys are updated field by field and
// never deleted — a lookup that misses a model must not drop it from the catalog.
// Returns the reconcile result, plus which catalog keys were touched.
function applyAnthropicCatalog(baseDir, models) {
  const pricingPath = path.join(baseDir, 'capabilities', 'anthropic-pricing.json');
  let catalog = {};
  try { catalog = JSON.parse(fs.readFileSync(pricingPath, 'utf-8')) || {}; } catch {}
  const touched = [];

  for (const [key, meta] of Object.entries(models || {})) {
    // Only real Anthropic model ids; the CLI's `[1m]` suffix is not one.
    if (!/^claude-[a-z0-9.-]+$/i.test(key) || UNSAFE_KEY_RE.test(key)) continue;
    if (!meta || typeof meta !== 'object') continue;
    const entry = { ...(catalog[key] || {}) };

    if (typeof meta.label === 'string' && meta.label.trim()) entry.label = meta.label.trim().slice(0, 80);
    if (['current', 'deprecated', 'retired'].includes(meta.lifecycle)) entry.lifecycle = meta.lifecycle;
    if (entry.lifecycle === 'deprecated') {
      if (typeof meta.retiresAt === 'string' && !Number.isNaN(Date.parse(meta.retiresAt))) {
        entry.retiresAt = new Date(meta.retiresAt).toISOString();
      }
    } else {
      delete entry.retiresAt;
    }
    if (typeof meta.context1m === 'boolean') entry.context1m = meta.context1m;
    for (const f of ['contextWindow', 'maxOutputTokens']) {
      if (typeof meta[f] === 'number' && Number.isFinite(meta[f]) && meta[f] > 0) entry[f] = Math.round(meta[f]);
    }
    for (const f of PRICING_FIELDS) {
      const v = _price(meta[f]);
      if (v !== undefined) entry[f] = v;
    }

    // A key we've never seen must arrive with something usable on it, or a
    // hallucinated id would enter the catalog as an empty entry.
    if (!catalog[key] && !entry.label && typeof entry.inputCostPerMTok !== 'number') continue;

    catalog[key] = entry;
    touched.push(key);
  }

  if (touched.length) {
    const out = {};
    for (const [k, v] of Object.entries(catalog)) if (!UNSAFE_KEY_RE.test(k)) out[k] = v;
    fs.writeFileSync(pricingPath, JSON.stringify(out, null, 2) + '\n');
  }
  const recon = reconcileAnthropicCatalog(baseDir, { clearNew: false });
  return { ...recon, touched };
}

// --- models.dev catalog ---
//
// https://models.dev publishes one JSON with every provider's models, prices and
// limits, so a refresh reads it once instead of asking a model to browse
// pricing pages. Only the providers this registry knows are extracted; the
// model `id` there is our `modelId`. The file is external input, so every field
// is copied by name and type, exactly like the subprocess merges above.

const MODELS_DEV_URL = 'https://models.dev/api.json';

// models.dev provider id → our providerKey.
const MODELS_DEV_PROVIDERS = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  deepseek: 'deepseek',
  moonshotai: 'moonshot',
  xai: 'xai',
};

function _posInt(v) {
  return (typeof v === 'number' && Number.isFinite(v) && v > 0) ? Math.round(v) : null;
}

// Reduce the raw models.dev document to { providerKey: { modelId: meta } } for
// the supported providers. Non-text models (image, video, embeddings) carry no
// chat price and are dropped. Anthropic's dated snapshot ids collapse onto the
// undated family id, which is the only one the API routes.
function normalizeModelsDevCatalog(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [devId, providerKey] of Object.entries(MODELS_DEV_PROVIDERS)) {
    const models = raw[devId]?.models;
    if (!models || typeof models !== 'object') continue;
    const byId = {};
    const entries = Object.values(models).filter(m => m && typeof m === 'object' && typeof m.id === 'string');
    const ids = new Set(entries.map(m => m.id));
    for (const m of entries) {
      let id = m.id;
      if (UNSAFE_KEY_RE.test(id)) continue;
      if (providerKey === 'anthropic' && ANTHROPIC_DATED_RE.test(id)) {
        const base = id.replace(ANTHROPIC_DATED_RE, '');
        if (ids.has(base) || byId[base]) continue;
        id = base;
      }
      const outputs = Array.isArray(m.modalities?.output) ? m.modalities.output : ['text'];
      if (!outputs.includes('text')) continue;
      const cost = (m.cost && typeof m.cost === 'object') ? m.cost : null;
      if (!cost) continue;
      const limit = (m.limit && typeof m.limit === 'object') ? m.limit : {};
      byId[id] = {
        modelId: id,
        label: typeof m.name === 'string' ? m.name.replace(/\s*\(latest\)\s*$/i, '').trim().slice(0, 80) : '',
        description: typeof m.description === 'string' ? m.description.trim().slice(0, 300) : '',
        reasoning: !!m.reasoning,
        deprecated: m.status === 'deprecated',
        contextWindow: _posInt(limit.context),
        maxOutputTokens: _posInt(limit.output),
        inputCostPerMTok: _price(cost.input),
        outputCostPerMTok: _price(cost.output),
        cacheReadCostPerMTok: _price(cost.cache_read ?? null),
        cacheCreateCostPerMTok: _price(cost.cache_write ?? null),
      };
    }
    out[providerKey] = byId;
  }
  return out;
}

async function fetchModelsDevCatalog({ url = MODELS_DEV_URL, timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
    return normalizeModelsDevCatalog(await res.json());
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// A label the scan generated from the id, not one somebody chose.
function _placeholderLabel(m) {
  return !m.label || m.label === m.name || m.label === m.modelId;
}

// Copy catalog facts onto one registry entry: prices, limits, a real label for
// a placeholder, a description where there is none, and current → deprecated.
// Never touches `disabled`, never retires (absence from the catalog is not a
// signal), never downgrades retired, and a rate the catalog lacks (null) never
// erases one we already have. Returns what changed.
function _applyCatalogMeta(entry, meta) {
  const changes = { priced: false, deprecated: false, other: false };
  for (const f of PRICING_FIELDS) {
    const v = meta[f];
    if (v === undefined || entry[f] === v) continue;
    if (v === null && typeof entry[f] === 'number') continue;
    entry[f] = v;
    changes.priced = true;
  }
  for (const f of ['contextWindow', 'maxOutputTokens']) {
    if (meta[f] != null && entry[f] !== meta[f]) { entry[f] = meta[f]; changes.other = true; }
  }
  if (meta.label && _placeholderLabel(entry) && entry.label !== meta.label) {
    entry.label = meta.label;
    changes.other = true;
  }
  if (meta.description && !entry.description) {
    entry.description = meta.description;
    changes.other = true;
  }
  if (meta.deprecated && (entry.lifecycle || 'current') === 'current') {
    entry.lifecycle = 'deprecated';
    changes.deprecated = true;
  }
  return changes;
}

// Apply a normalized models.dev catalog to models.json, keyed by providerKey +
// modelId. Third-party providers are update-only: what exists is decided by the
// provider's own /models scan, and a phantom row would be retired by the next
// one. Anthropic has no scan, so its entries also land in anthropic-pricing.json
// and reconcileAnthropicCatalog adds the missing ones.
// Returns { [providerKey]: { updated, repriced, added, deprecated } } (names).
function applyModelsDevCatalog(baseDir, catalog) {
  const result = {};
  if (!catalog || typeof catalog !== 'object') return result;
  const data = readModelsFile(baseDir);
  const known = new Set(Object.keys(data.providers));
  let dirty = false;

  for (const [providerKey, models] of Object.entries(catalog)) {
    if (!known.has(providerKey) || !models || typeof models !== 'object') continue;
    const r = { updated: [], repriced: [], added: [], deprecated: [] };
    for (const entry of data.models) {
      if (entry.providerKey !== providerKey) continue;
      const meta = models[entry.modelId] || models[(entry.modelId || '').replace(ANTHROPIC_DATED_RE, '')];
      if (!meta) continue;
      const ch = _applyCatalogMeta(entry, meta);
      const name = entry.label || entry.name;
      if (ch.priced) r.repriced.push(name);
      if (ch.deprecated) r.deprecated.push(name);
      if (ch.priced || ch.deprecated || ch.other) { r.updated.push(name); dirty = true; }
    }
    result[providerKey] = r;
  }
  if (dirty) writeModelsFile(baseDir, data);

  if (catalog.anthropic && known.has('anthropic')) {
    const pricingPath = path.join(baseDir, 'capabilities', 'anthropic-pricing.json');
    let file = {};
    try { file = JSON.parse(fs.readFileSync(pricingPath, 'utf-8')) || {}; } catch {}
    const out = {};
    for (const [k, v] of Object.entries(file)) if (!UNSAFE_KEY_RE.test(k)) out[k] = v;
    for (const [id, meta] of Object.entries(catalog.anthropic)) {
      if (!/^claude-[a-z0-9.-]+$/i.test(id)) continue;
      const entry = { ...(out[id] || {}) };
      if (!entry.label && meta.label) entry.label = meta.label;
      if (!entry.description && meta.description) entry.description = meta.description;
      if (typeof entry.reasoning !== 'boolean' && typeof meta.reasoning === 'boolean') entry.reasoning = meta.reasoning;
      // Retirement only on an explicit vendor statement (lifecycle 'retired');
      // deprecation never reverts to current.
      if (meta.lifecycle === 'retired') {
        entry.lifecycle = 'retired';
        delete entry.retiresAt;
      } else if (meta.deprecated && (entry.lifecycle || 'current') === 'current') {
        entry.lifecycle = 'deprecated';
      }
      if (entry.lifecycle === 'deprecated' && typeof meta.retiresAt === 'string' && !Number.isNaN(Date.parse(meta.retiresAt))) {
        entry.retiresAt = new Date(meta.retiresAt).toISOString();
      }
      if (!entry.lifecycle) entry.lifecycle = 'current';
      if (meta.contextWindow != null) {
        entry.contextWindow = meta.contextWindow;
        entry.context1m = meta.contextWindow >= 1000000;
      }
      if (meta.maxOutputTokens != null) entry.maxOutputTokens = meta.maxOutputTokens;
      for (const f of PRICING_FIELDS) {
        if (meta[f] === undefined) continue;
        if (meta[f] === null && typeof entry[f] === 'number') continue;
        entry[f] = meta[f];
      }
      out[id] = entry;
    }
    ensureDir(path.join(baseDir, 'capabilities'));
    fs.writeFileSync(pricingPath, JSON.stringify(out, null, 2) + '\n');
    const recon = reconcileAnthropicCatalog(baseDir, { clearNew: false });
    result.anthropic = result.anthropic || { updated: [], repriced: [], added: [], deprecated: [] };
    result.anthropic.added = recon.added;
  }
  return result;
}

// The models a pricing lookup would still be for: enabled, not retired, and
// missing an input or output price. Disabled rows are never routed, so their
// price is nobody's concern.
function listUnpricedModels(baseDir) {
  return readModelsFile(baseDir).models
    .filter(m => m.modelId && !m.disabled && (m.lifecycle || 'current') !== 'retired')
    .filter(m => typeof m.inputCostPerMTok !== 'number' || typeof m.outputCostPerMTok !== 'number')
    .map(m => ({ name: m.name, label: m.label, providerKey: m.providerKey, modelId: m.modelId }));
}

// --- Provider model scanning ---

// Non-chat OpenAI models
const OPENAI_MODEL_EXCLUDE = /^(ft:|babbage|davinci|whisper|dall-e|text-embedding|text-moderation|canary-|tts-)|embedding|realtime|audio|transcri|sora|gpt-image|chatgpt-image|omni-mod|-tts|-search-|-codex|-deep-research|-instruct|^gpt-3\.5|^gpt-4(?!\.\d)|^gpt-4o/i;
// Dated variants (gpt-5.4-2026-03-05) and aliases (-chat-latest)
const OPENAI_DATED_RE = /-(20\d{2}-\d{2}-\d{2})$|-chat-latest$/;
// Non-text Gemini models, aliases, and pinned versions
const GEMINI_MODEL_EXCLUDE = /tts|image|nano-banana|robotics|computer-use|deep-research|lyria|^gemma|-latest$|-customtools|-\d{3}$/i;
// Non-text xAI models (Imagine image/video, voice), and multi-agent, which
// takes no client function tools
const XAI_MODEL_EXCLUDE = /imagine|image|video|voice|tts|stt|transcri|embed|multi-agent/i;

function _scanExclude(providerKey, adapter) {
  if (adapter === 'gemini') return GEMINI_MODEL_EXCLUDE;
  if (providerKey === 'xai') return XAI_MODEL_EXCLUDE;
  return OPENAI_MODEL_EXCLUDE;
}
// Dated Anthropic variants (claude-opus-4-7-20250715)
const ANTHROPIC_DATED_RE = /-(\d{8})$/;

// cacheCreate1hCostPerMTok is optional: without it the 1-hour write rate is 2 x input (public/cost.js).
const PRICING_FIELDS = ['inputCostPerMTok', 'outputCostPerMTok', 'cacheReadCostPerMTok', 'cacheCreateCostPerMTok', 'cacheCreate1hCostPerMTok'];

// Hardcoded safety net of currently-offered Anthropic models, with list prices
// (USD per MTok: input, output, cache hit, 5-minute cache write) as of the
// vendor's pricing page. Guarantees these exist, priced, in models.json even
// with no refresh at all: the server reconciles this catalog at boot
// (ensureAnthropicModels). anthropic-pricing.json overrides it field by field,
// and a refresh keeps that file current from Anthropic's docs and models.dev,
// adding newly released models. To ship a new release, add it here too.
// `context1m` marks the models whose name the CLI accepts with a `[1m]` suffix.
const _anthPrice = (input, output, cacheRead, cacheCreate) => ({
  inputCostPerMTok: input, outputCostPerMTok: output, cacheReadCostPerMTok: cacheRead, cacheCreateCostPerMTok: cacheCreate,
});
const ANTHROPIC_CATALOG_FALLBACK = {
  'claude-fable-5-2': { label: 'Claude Fable 5.2', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: 'For demanding reasoning and long-horizon agentic work', ..._anthPrice(8, 40, 0.2, 10) },
  'claude-fable-5-1': { label: 'Claude Fable 5.1', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(10, 50, 0.25, 12.5) },
  'claude-fable-5': { label: 'Claude Fable 5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: "Anthropic's most capable model — hardest reasoning and longest-running agentic work", ..._anthPrice(10, 50, 1, 12.5) },
  'claude-opus-5-5': { label: 'Claude Opus 5.5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: 'For long-running agentic coding and knowledge work', ..._anthPrice(4, 20, 0.2, 5) },
  'claude-opus-5': { label: 'Claude Opus 5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: 'For complex agentic coding and enterprise work', ..._anthPrice(5, 25, 0.5, 6.25) },
  'claude-opus-4-8': { label: 'Claude Opus 4.8', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(5, 25, 0.5, 6.25) },
  'claude-opus-4-7': { label: 'Claude Opus 4.7', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(5, 25, 0.5, 6.25) },
  'claude-opus-4-6': { label: 'Claude Opus 4.6', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(5, 25, 0.5, 6.25) },
  'claude-opus-4-5': { label: 'Claude Opus 4.5', reasoning: true, context1m: false, contextWindow: 200000, maxOutputTokens: 64000, lifecycle: 'current', ..._anthPrice(5, 25, 0.5, 6.25) },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: 'The best combination of speed and intelligence', ..._anthPrice(2, 10, 0.1, 2.5) },
  'claude-sonnet-5': { label: 'Claude Sonnet 5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(2, 10, 0.2, 2.5) },
  'claude-sonnet-4-6': { label: 'Claude Sonnet 4.6', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', ..._anthPrice(3, 15, 0.3, 3.75) },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', reasoning: true, context1m: true, contextWindow: 1000000, maxOutputTokens: 128000, lifecycle: 'current', description: 'For high-volume, latency-sensitive tasks such as classification, extraction, and routing', ..._anthPrice(0.1, 0.5, 0.01, 0.125) },
  'claude-haiku-4-5': { label: 'Claude Haiku 4.5', reasoning: false, context1m: false, contextWindow: 200000, maxOutputTokens: 64000, lifecycle: 'current', ..._anthPrice(1, 5, 0.1, 1.25) },
};

// Reconcile models.json against the Anthropic catalog (hardcoded fallback merged
// with anthropic-pricing.json, which the refresh subprocess keeps current).
// Adds missing current/deprecated models (flagged isNew), updates lifecycle and
// pricing, and disables models the catalog marks retired. Retirement only happens
// for entries explicitly marked lifecycle:'retired' — never on mere absence —
// to avoid false positives from an incomplete fallback.
function reconcileAnthropicCatalog(baseDir, opts = {}) {
  const result = { status: 'ok', added: [], deprecated: [], retired: [], total: 0 };
  const pricingPath = path.join(baseDir, 'capabilities', 'anthropic-pricing.json');
  let fileCatalog = {};
  try { fileCatalog = JSON.parse(fs.readFileSync(pricingPath, 'utf-8')) || {}; } catch {}
  const catalog = {};
  for (const key of new Set([...Object.keys(ANTHROPIC_CATALOG_FALLBACK), ...Object.keys(fileCatalog)])) {
    catalog[key] = { ...(ANTHROPIC_CATALOG_FALLBACK[key] || {}), ...(fileCatalog[key] || {}) };
  }

  const data = readModelsFile(baseDir);
  const baseOf = (m) => (m.modelId || m.name || '').replace(ANTHROPIC_DATED_RE, '');
  const existingNames = new Set(data.models.map(m => m.name));
  const byBase = new Map();
  for (const m of data.models) {
    if (m.providerKey !== 'anthropic') continue;
    byBase.set(m.name, m);
    byBase.set(baseOf(m), m);
    if (opts.clearNew && m.isNew) m.isNew = false;
  }

  for (const [key, meta] of Object.entries(catalog)) {
    const lifecycle = ['current', 'deprecated', 'retired'].includes(meta.lifecycle) ? meta.lifecycle : 'current';
    const retiresAt = (typeof meta.retiresAt === 'string' && meta.retiresAt) ? meta.retiresAt : null;
    const existing = byBase.get(key);
    result.total++;

    if (lifecycle === 'retired') {
      if (existing && existing.lifecycle !== 'retired') {
        existing.lifecycle = 'retired';
        existing.disabled = true;
        existing.retiresAt = null;
        result.retired.push(existing.label || existing.name);
      }
      continue;
    }

    if (!existing) {
      if (existingNames.has(key)) continue;
      const entry = {
        name: key,
        label: meta.label || key,
        description: meta.description || '',
        providerKey: 'anthropic',
        provider: 'anthropic',
        modelId: meta.modelId || key,
        systemPromptMode: 'passthrough',
        reasoning: !!meta.reasoning,
        context1m: !!meta.context1m,
        disabled: false,
        lifecycle,
        retiresAt,
        isNew: true,
        contextWindow: typeof meta.contextWindow === 'number' ? meta.contextWindow : null,
        maxOutputTokens: typeof meta.maxOutputTokens === 'number' ? meta.maxOutputTokens : null,
      };
      for (const f of PRICING_FIELDS) if (typeof meta[f] === 'number') entry[f] = meta[f];
      data.models.push(validateModel(entry));
      existingNames.add(key);
      byBase.set(key, entry);
      byBase.set(baseOf(entry), entry);
      result.added.push(entry.label || key);
    } else {
      existing.lifecycle = lifecycle;
      // Anthropic routes by the undated family name; a dated snapshot id goes
      // stale and the API answers not_found (proxy.js sends modelId verbatim).
      // Repair here so existing installs heal on reconcile, not just new rows.
      if (existing.providerKey === 'anthropic' && ANTHROPIC_DATED_RE.test(existing.modelId || '')) {
        existing.modelId = key.replace(ANTHROPIC_DATED_RE, '');
      }
      existing.retiresAt = lifecycle === 'deprecated' ? retiresAt : null;
      if (typeof meta.context1m === 'boolean') existing.context1m = meta.context1m;
      if (typeof meta.contextWindow === 'number') existing.contextWindow = meta.contextWindow;
      if (typeof meta.maxOutputTokens === 'number') existing.maxOutputTokens = meta.maxOutputTokens;
      for (const f of PRICING_FIELDS) if (typeof meta[f] === 'number') existing[f] = meta[f];
      if (lifecycle === 'deprecated') result.deprecated.push(existing.label || existing.name);
    }
  }
  writeModelsFile(baseDir, data);
  return result;
}

function _sanitizeModelName(modelId, existingNames) {
  let name = modelId.toLowerCase()
    .replace(/^models\//, '')
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-/, '')
    .slice(0, 50);
  if (name.length < 2) name = 'model-' + name;
  if (!/^[a-z0-9]/.test(name)) name = 'm' + name;
  let candidate = name;
  let suffix = 2;
  while (existingNames.has(candidate)) {
    candidate = name.slice(0, 46) + '-' + suffix++;
  }
  return candidate;
}

async function _fetchOpenAICompatModels(apiBaseUrl, apiKey, exclude = OPENAI_MODEL_EXCLUDE) {
  const url = apiBaseUrl.replace(/\/+$/, '') + '/models';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      headers: { 'Authorization': `Bearer ${apiKey}` },
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const status = res.status;
      if (status === 401) throw new Error('Invalid API key');
      if (status === 429) throw new Error('Rate limited — try again later');
      throw new Error(`HTTP ${status}: ${res.statusText}`);
    }
    const data = await res.json();
    const items = Array.isArray(data.data) ? data.data : [];
    const filtered = items.filter(m => m.id && !exclude.test(m.id));
    // Dedup dated variants: keep base name, drop dated suffixes
    const baseIds = new Set(filtered.map(m => m.id.replace(OPENAI_DATED_RE, '')));
    return filtered
      .filter(m => !OPENAI_DATED_RE.test(m.id) || !baseIds.has(m.id.replace(OPENAI_DATED_RE, '')) || m.id === m.id.replace(OPENAI_DATED_RE, ''))
      .filter(m => !OPENAI_DATED_RE.test(m.id))
      .map(m => ({
        modelId: m.id,
        displayName: m.id,
        description: '',
        contextWindow: null,
        maxOutputTokens: null,
      }));
  } finally {
    clearTimeout(timer);
  }
}

async function _fetchGeminiModels(apiBaseUrl, apiKey) {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const all = [];
  let pageToken = null;
  for (let page = 0; page < 5; page++) {
    let url = `${base}/models?key=${apiKey}&pageSize=100`;
    if (pageToken) url += `&pageToken=${pageToken}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetch(url, { signal: ctrl.signal });
      if (!res.ok) {
        const status = res.status;
        if (status === 400 || status === 403) throw new Error('Invalid API key');
        if (status === 429) throw new Error('Rate limited — try again later');
        throw new Error(`HTTP ${status}: ${res.statusText}`);
      }
      const data = await res.json();
      const models = Array.isArray(data.models) ? data.models : [];
      for (const m of models) {
        if (!m.supportedGenerationMethods?.includes('generateContent')) continue;
        const modelId = (m.name || '').replace(/^models\//, '');
        if (!modelId || GEMINI_MODEL_EXCLUDE.test(modelId)) continue;
        all.push({
          modelId,
          displayName: m.displayName || modelId,
          description: m.description || '',
          contextWindow: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : null,
          maxOutputTokens: typeof m.outputTokenLimit === 'number' ? m.outputTokenLimit : null,
        });
      }
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    } finally {
      clearTimeout(timer);
    }
  }
  return all;
}

async function scanProviderModels(baseDir) {
  const data = readModelsFile(baseDir);
  const secrets = readSecrets(baseDir);
  const existingModelIds = new Set(data.models.map(m => m.modelId));
  const existingNames = new Set(data.models.map(m => m.name));
  const results = {};

  // Hit every keyed provider's /models API concurrently — this is pure network
  // wait, and a serial loop made a refresh sit through each provider's timeout
  // in turn. Anthropic is handled separately by reconcileAnthropicCatalog below
  // (works without an API key).
  const fetched = await Promise.all(
    Object.entries(data.providers)
      .filter(([key]) => key !== 'anthropic')
      .map(async ([key, prov]) => {
        const apiKey = secrets.providerKeys?.[key] || '';
        if (!apiKey) return { key, skipped: 'No API key configured' };
        const adapter = PROVIDER_ADAPTER_MAP[key] || 'openai';
        const t0 = Date.now();
        try {
          const raw = adapter === 'gemini'
            ? await _fetchGeminiModels(prov.apiBaseUrl || '', apiKey)
            : await _fetchOpenAICompatModels(prov.apiBaseUrl || '', apiKey, _scanExclude(key, adapter));
          return { key, adapter, raw, ms: Date.now() - t0 };
        } catch (err) {
          return { key, error: err.message || String(err), ms: Date.now() - t0 };
        }
      })
  );

  // Merge serially: name sanitizing and dedup share mutable state across
  // providers, so only the network half above is parallel.
  for (const res of fetched) {
    const { key, adapter, raw } = res;
    if (res.skipped) {
      results[key] = { status: 'skipped', error: res.skipped, added: [] };
      continue;
    }
    if (res.error) {
      results[key] = { status: 'error', error: res.error, added: [], ms: res.ms };
      continue;
    }
    const exclude = _scanExclude(key, adapter);
    const liveIds = new Set(raw.map(m => m.modelId));
    const added = [];
    const retired = [];
    // Recompute isNew + retirement against the live list
    for (const m of data.models) {
      if (m.providerKey !== key) continue;
      if (m.isNew) m.isNew = false;
      // Decommission detection: a model we'd normally track but the API no
      // longer returns. Guarded by the exclude regex so filtered-out models
      // (embeddings, dated aliases, etc.) are never falsely retired.
      if (m.modelId && !exclude.test(m.modelId) && !liveIds.has(m.modelId) && m.lifecycle !== 'retired') {
        m.lifecycle = 'retired';
        m.disabled = true;
        retired.push(m.label || m.name);
      }
    }
    for (const m of raw) {
      if (existingModelIds.has(m.modelId)) continue;
      const name = _sanitizeModelName(m.modelId, existingNames);
      existingNames.add(name);
      existingModelIds.add(m.modelId);
      const entry = validateModel({
        name,
        label: m.displayName !== m.modelId ? m.displayName : name,
        description: m.description || '',
        providerKey: key,
        provider: adapter,
        modelId: m.modelId,
        systemPromptMode: 'replace',
        reasoning: false,
        disabled: true,
        lifecycle: 'current',
        isNew: true,
        contextWindow: m.contextWindow || null,
        maxOutputTokens: m.maxOutputTokens || null,
      });
      data.models.push(entry);
      added.push({ name, label: entry.label, modelId: m.modelId });
    }
    results[key] = { status: 'ok', total: raw.length, added, retired, ms: res.ms };
  }

  writeModelsFile(baseDir, data);
  // Anthropic: ensure all current models exist + apply lifecycle flags
  results.anthropic = reconcileAnthropicCatalog(baseDir, { clearNew: true });
  return results;
}

// The ids the registry already knows for Anthropic (models.json, the hardcoded
// fallback, anthropic-pricing.json, models.dev): the vendor pages may describe
// these, but only list new ones through the overview or the Models API.
function _knownAnthropicIds(baseDir, devAnthropic) {
  const ids = new Set(Object.keys(ANTHROPIC_CATALOG_FALLBACK));
  for (const m of readModelsFile(baseDir).models) {
    if (m.providerKey === 'anthropic' && m.modelId) ids.add(m.modelId.replace(ANTHROPIC_DATED_RE, ''));
  }
  try {
    const file = JSON.parse(fs.readFileSync(path.join(baseDir, 'capabilities', 'anthropic-pricing.json'), 'utf-8')) || {};
    for (const k of Object.keys(file)) ids.add(k);
  } catch {}
  for (const k of Object.keys(devAnthropic || {})) ids.add(k);
  return ids;
}

// Overlay Anthropic's own data on models.dev's anthropic part: the vendor wins
// wherever it gives a value; a field it lacks keeps models.dev's.
function mergeAnthropicCatalog(devCatalog, vendorCatalog) {
  const merged = { ...(devCatalog || {}) };
  if (!vendorCatalog || !Object.keys(vendorCatalog).length) return merged;
  const anthropic = { ...(merged.anthropic || {}) };
  for (const [id, meta] of Object.entries(vendorCatalog)) {
    if (UNSAFE_KEY_RE.test(id)) continue;
    const entry = { ...(anthropic[id] || {}) };
    for (const [k, v] of Object.entries(meta)) if (v !== undefined && v !== null) entry[k] = v;
    anthropic[id] = entry;
  }
  merged.anthropic = anthropic;
  return merged;
}

// The registry refresh without a UI: the provider scan, models.dev and
// Anthropic's own sources (docs pages, plus the Models API with a stored key).
// The Models page (ws/capabilities-handler.js) and Pro's daily model review
// both run this; the page adds its pricing-gap lookup after it.
// The network fetches all start at once; the writes then land in order (scan,
// then the merged catalog). A catalog or Anthropic-source failure is reported,
// never thrown — the scan already landed and nothing existing is removed.
// `opts.fetchModelsDev` / `opts.fetchAnthropic` replace the fetchers (tests).
async function refreshModelRegistry(baseDir, opts = {}) {
  const t0 = Date.now();
  const timings = {};
  const timed = (name, p) => Promise.resolve(p).finally(() => { timings[name] = Date.now() - t0; });
  const fetchDev = opts.fetchModelsDev || fetchModelsDevCatalog;
  const fetchAnth = opts.fetchAnthropic || anthropicCatalog.fetchAnthropicSources;

  const devP = timed('modelsDevMs', Promise.resolve().then(() => fetchDev()))
    .then(c => ({ catalog: c }), err => ({ error: err?.message || String(err) }));
  const anthP = timed('anthropicMs', Promise.resolve().then(() => fetchAnth({ apiKey: getAnthropicApiKey(baseDir) })))
    .catch(err => ({ errors: [err?.message || String(err)] }));
  const scan = await timed('scanMs', scanProviderModels(baseDir));
  const [dev, sources] = await Promise.all([devP, anthP]);

  const vendor = anthropicCatalog.buildAnthropicCatalog(sources || {}, _knownAnthropicIds(baseDir, dev.catalog?.anthropic));
  const anthropic = {
    listed: vendor.listed.length,
    priced: vendor.priced.length,
    errors: Array.isArray(sources?.errors) ? sources.errors.slice(0, 8) : [],
    usedApi: !!sources?.api,
    added: [],
  };

  let catalog = null;
  let catalogError = dev.error || null;
  const merged = mergeAnthropicCatalog(dev.catalog, vendor.catalog);
  if (Object.keys(merged).length) {
    try {
      catalog = applyModelsDevCatalog(baseDir, merged);
      // The additions this refresh made (the scan's reconcile adds what the
      // shipped catalog knows, the catalog merge the rest) that Anthropic's own
      // sources list — a models.dev-only addition is models.dev's to report.
      const vendorLabels = new Set(vendor.listed.map(id => vendor.catalog[id]?.label || id));
      const added = [...(scan.anthropic?.added || []), ...(catalog.anthropic?.added || [])];
      anthropic.added = [...new Set(added.filter(l => vendorLabels.has(l)))];
    } catch (err) {
      catalogError = err.message || String(err);
    }
  }
  timings.totalMs = Date.now() - t0;
  const perProvider = Object.entries(scan).filter(([, r]) => typeof r.ms === 'number').map(([k, r]) => `${k} ${r.ms}`).join(', ');
  console.log(`  Models: refresh scan ${timings.scanMs} ms${perProvider ? ` (${perProvider})` : ''}, models.dev ${timings.modelsDevMs} ms, Anthropic sources ${timings.anthropicMs} ms, total ${timings.totalMs} ms`);
  return { scan, catalog, catalogError, anthropic, timings };
}

// Make sure the shipped Anthropic catalog is in the registry without a manual
// refresh: the server runs this at boot, so a model added to the fallback (or
// the shipped anthropic-pricing.json) is selectable on the next start. Adds the
// Anthropic provider row when a fresh data dir has none. Never throws.
function ensureAnthropicModels(baseDir) {
  try {
    const data = readModelsFile(baseDir);
    if (!data.providers.anthropic) {
      data.providers.anthropic = { label: 'Anthropic', apiBaseUrl: '' };
      writeModelsFile(baseDir, data);
    }
    return reconcileAnthropicCatalog(baseDir, { clearNew: false });
  } catch (err) {
    return { status: 'error', error: err.message || String(err), added: [], deprecated: [], retired: [], total: 0 };
  }
}

module.exports = {
  KNOWN_TOOLS,
  PROVIDER_ADAPTER_MAP,
  KNOWN_SKILLS,
  HOOK_EVENTS,
  MATCHER_EVENTS,
  listSkills,
  saveSkill,
  deleteSkill,
  listAgents: agentsCrud.list,
  saveAgent: agentsCrud.save,
  deleteAgent: agentsCrud.delete,
  listHooks,
  saveHook,
  deleteHook,
  ensureHookReporters,
  pruneProjectHookReporters,
  listModels,
  listModelsWithAvailability,
  loadModel,
  saveModel,
  deleteModel,
  listProviders,
  saveProvider,
  deleteProvider,
  getModelPricing,
  contextWindowFor,
  scanProviderModels,
  refreshModelRegistry,
  mergeAnthropicCatalog,
  ensureAnthropicModels,
  reconcileAnthropicCatalog,
  applyProviderPricing,
  applyAnthropicCatalog,
  fetchModelsDevCatalog,
  normalizeModelsDevCatalog,
  applyModelsDevCatalog,
  listUnpricedModels,
  listProxyRules,
  addProxyRule,
  toggleProxyRule,
  deleteProxyRule,
  updateProxyRule,
  reorderProxyRules,
  readProxyRuleSource,
  isValidRuleId,
  hasClaudeSubscription,
  getAnthropicApiKey,
  getProviderKey,
  setProviderKey,
  exportKeyBundle,
  importKeyBundle,
  resolveAuth,
  resolveAvailability,
  resolveHeadlessAuth,
  getInteractiveAuth,
  claudeCredentials,
  readAppPrefs,
  writeAppPrefs,
  getClaudeAuthPref,
  setClaudeAuthPref,
  CLI_MODEL_ALIASES,
  getCliModelPref,
  setCliModelPref,
  getFallbackEnginePref,
  setFallbackEnginePref,
};
