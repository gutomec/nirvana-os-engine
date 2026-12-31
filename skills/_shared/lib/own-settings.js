/**
 * own-settings.js — what a person configured that an engine program needs
 * before its first line: where the library is, which of its entries a project
 * sees, and the keys of the services its squads use.
 *
 * The library comes from the `library` section of config.yaml, the project's
 * over the global one, and the keys from ~/.nirvana/keys.json, never from a
 * file of the project. Each is put in the environment, where the readers of
 * SQUADS_DIR and of a squad's own variables already look. A variable the person
 * set in their shell wins and is left alone.
 *
 * A child process inherits what this put there, and may work in another
 * project. NIRVANA_OWN_SETTINGS names what came from here, with a digest of each
 * value, so the child puts its own in its place and takes a value somebody set
 * in between for what it is.
 *
 * CommonJS, like paths.js: `.js` callers load it. settings.ts holds the same
 * keys with their descriptions; the parity is in own-settings.test.ts.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { envPath, expandPath } = require('./env-path.js');
const { resolveProjectRoot } = require('./project-root.js');

const MARK = 'NIRVANA_OWN_SETTINGS';

/** `library.<name>` of config.yaml and the variable its readers look at. */
const LIBRARY = {
  squads_dir: { variable: 'SQUADS_DIR', folder: true },
  businesses_dir: { variable: 'BUSINESSES_DIR', folder: true },
  mind_clones_dir: { variable: 'DNA_LIBRARY', folder: true },
  include_only: { variable: 'NIRVANA_GLOBAL_INCLUDE_ONLY' },
  exclude: { variable: 'NIRVANA_GLOBAL_EXCLUDE' },
};

function nirvanaDir(env) {
  return path.join(envPath('NIRVANA_HOME', env) || os.homedir(), '.nirvana');
}

function readJson(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

const digest = (value) => crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);

function marksOf(env) {
  try { return JSON.parse(env[MARK] || '{}') || {}; } catch { return {}; }
}

/** Whether `env[name]` was put there by applyOwnSettings, in this process or in the one that started it. */
function isOwnSetting(env, name) {
  const mark = marksOf(env)[name];
  return !!mark && env[name] !== undefined && digest(env[name]) === mark;
}

/** The `library` section of a config.yaml. One that does not parse is settings.ts's to report. */
function librarySection(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  if (!/^library\s*:/m.test(text)) return {};
  try {
    const block = (require('yaml').parse(text) || {}).library;
    return block && typeof block === 'object' && !Array.isArray(block) ? block : {};
  } catch { return {}; }
}

function libraryValue(name, block, env) {
  const raw = block[name];
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return LIBRARY[name].folder ? expandPath(raw, env) : raw.trim();
}

/** Whether the project itself says where the library is, so its indexes describe that library and not the global one. */
function projectMovesLibrary(projectRoot, env = process.env) {
  if (!projectRoot) return false;
  const own = librarySection(path.join(projectRoot, '.nirvana', 'config.yaml'));
  return Object.keys(LIBRARY).some((name) => LIBRARY[name].folder && libraryValue(name, own, env));
}

// ── keys ────────────────────────────────────────────────────────────────────

/**
 * `{ global: { NAME: value }, projects: { <folder>: { NAME: value } }, decisions: { NAME: value } }`,
 * readable by the person alone. The first two reach every program a run starts.
 * `decisions` never does: those are for the engine's own calls to the decision
 * models (decision-model.ts), and OPENAI_API_KEY in the environment of an AI
 * program would change the account it runs on.
 */
function keysFile(env = process.env) {
  return env.NIRVANA_KEYS_FILE || path.join(nirvanaDir(env), 'keys.json');
}

/** One spelling per project folder. */
function projectKey(projectRoot) {
  let dir = path.resolve(projectRoot);
  try { dir = fs.realpathSync.native(dir); } catch { /* as given */ }
  return process.platform === 'win32' ? dir.toLowerCase() : dir;
}

const OF_THE_SYSTEM = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'TMPDIR', 'TMP', 'TEMP', 'PWD',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
  'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMFILES', 'PROGRAMDATA', 'WINDIR',
  'SQUADS_DIR', 'SQUADS_LEGACY_DIR', 'BUSINESSES_DIR', 'BUSINESSES_LIBRARY', 'DNA_LIBRARY', 'LLM_CASCADE', 'BASH_ENV', 'ENV',
]);
const OF_NIRVANA = /^(?:NIRVANA|HARNESS|MAESTRO|USE|NOT_USE)_/;
/** Variables that change which code a program loads. A token of those tools is still a key. */
const OF_THE_TOOLS = /^(?:BUN|NODE|NPM|GIT|SSH|PYTHON|LD|DYLD|XDG|LC|CLAUDE|CODEX)_/;

/** Why `name` cannot be kept as a key, or null. */
function keyNameError(name) {
  if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) return 'a key is named with letters, digits and _';
  const upper = name.toUpperCase();
  if (OF_NIRVANA.test(upper)) return 'the name belongs to Nirvana (nrv config list shows its settings)';
  if (OF_THE_SYSTEM.has(upper) || (OF_THE_TOOLS.test(upper) && !/(?:TOKEN|KEY|SECRET|PASSWORD)$/.test(upper))) return 'the name belongs to the system or to a tool, and is set in the terminal';
  return null;
}

function usableKeys(entries) {
  const out = {};
  for (const [name, value] of Object.entries(entries && typeof entries === 'object' ? entries : {})) {
    if (typeof value === 'string' && value && !keyNameError(name)) out[name] = value;
  }
  return out;
}

/** The keys in force for a project (its own over the global ones), or the global ones when it is null. */
function keysFor(projectRoot, env = process.env) {
  const all = readJson(keysFile(env));
  const own = projectRoot && all.projects && typeof all.projects === 'object' ? all.projects[projectKey(projectRoot)] : null;
  return { ...usableKeys(all.global), ...usableKeys(own) };
}

/** The keys of the decision models, for the module that calls them. */
function decisionKeys(env = process.env) {
  return usableKeys(readJson(keysFile(env)).decisions);
}

// ── putting it in place ─────────────────────────────────────────────────────

let applied = false;

/**
 * Puts the library's place and the keys in `env`. Once per process, unless
 * `again` says the files changed.
 */
function applyOwnSettings({ env = process.env, cwd = process.cwd(), again = false } = {}) {
  if (env === process.env && applied && !again) return;
  if (env === process.env) applied = true;
  for (const name of Object.keys(marksOf(env))) if (isOwnSetting(env, name)) delete env[name];
  const marks = {};
  const put = (name, value) => {
    if (!value || (env[name] !== undefined && env[name] !== '')) return;
    env[name] = value;
    marks[name] = digest(value);
  };

  const projectRoot = resolveProjectRoot({ cwd, env });
  const own = projectRoot ? librarySection(path.join(projectRoot, '.nirvana', 'config.yaml')) : {};
  const every = librarySection(path.join(nirvanaDir(env), 'config.yaml'));
  const businesses = !env.BUSINESSES_DIR && (libraryValue('businesses_dir', own, env) || libraryValue('businesses_dir', every, env));
  for (const [name, { variable }] of Object.entries(LIBRARY)) put(variable, libraryValue(name, own, env) || libraryValue(name, every, env));
  // The mind-clones live inside the businesses folder, and go with it when nothing says where they are.
  if (businesses) {
    put('BUSINESSES_LIBRARY', path.join(businesses, '_library'));
    put('DNA_LIBRARY', path.join(businesses, '_library', 'dna'));
  }
  for (const [name, value] of Object.entries(keysFor(projectRoot, env))) put(name, value);

  if (Object.keys(marks).length) env[MARK] = JSON.stringify(marks);
  else delete env[MARK];
}

// ── the `.env` older versions read ──────────────────────────────────────────

const movedFile = (env = process.env) => path.join(nirvanaDir(env), 'env-moved.json');

/** The names a dotenv text gives a value to. One still empty is waiting for the person, and is looked at once it is filled. */
function envNamesIn(text) {
  const names = [];
  for (const match of text.matchAll(/^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(?!#|""\s*$|''\s*$)\S/gm)) names.push(match[1]);
  return names;
}

/** Where older versions read settings: the project's files first, then the person's. With `only`, that project's alone. */
function oldEnvFiles({ env = process.env, cwd = process.cwd(), only } = {}) {
  const projectRoot = only || resolveProjectRoot({ cwd, env });
  return {
    projectRoot,
    project: projectRoot ? [path.join(projectRoot, '.env.local'), path.join(projectRoot, '.env')] : [],
    everywhere: only ? [] : [path.join(nirvanaDir(env), '.env'), path.join(os.homedir(), '.claude', '.env'), path.join(os.homedir(), '.env')],
  };
}

/** Whether one of those files has a name that was never looked at (move-env.ts looks at each once). */
function hasOldEnv(options = {}) {
  const { project, everywhere } = oldEnvFiles(options);
  let seen = null;
  for (const file of [...project, ...everywhere]) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (seen === null) seen = readJson(movedFile(options.env || process.env));
    const known = new Set(Array.isArray(seen[file]) ? seen[file] : []);
    if (envNamesIn(text).some((name) => !known.has(name))) return true;
  }
  return false;
}

module.exports = {
  LIBRARY, applyOwnSettings, decisionKeys, envNamesIn, hasOldEnv, isOwnSetting, keyNameError, keysFile, keysFor, movedFile, oldEnvFiles, projectKey, projectMovesLibrary, readJson,
};
