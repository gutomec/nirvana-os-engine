/**
 * paths.js — scope-aware path resolution across the Nirvana system.
 *
 * Returns paths that automatically follow NIRVANA_SCOPE (global/project/merge)
 * by reading <project>/.env via scope.ts. In project mode, registry/state/logs
 * persist under <project>/.nirvana/ instead of $HOME, so two scope=project
 * projects on the same machine never collide.
 *
 * Usage (default — scope-aware, recommended):
 *   const paths = require('./paths.js');
 *   paths.SQUADS_REGISTRY_PATH  // resolves per current scope
 *
 * Usage (explicit scope override, useful for tests / cross-project tooling):
 *   const { resolvePaths } = require('./paths.js');
 *   const p = resolvePaths({ mode: 'global' });
 *   p.SQUADS_REGISTRY_PATH
 *
 * Usage (legacy global-only — opt-out of scope awareness):
 *   const p = resolvePaths({ mode: 'global', skipScopeFile: true });
 *
 * Resolution priority (highest wins):
 *   1. process.env.<KEY> — explicit override (CI / scripts)
 *   2. scope-aware path (when scope.mode = 'project' and projectRoot is found)
 *   3. global default ($NIRVANA_HOME or $HOME)
 *
 * Backward compatibility:
 *   When NIRVANA_SCOPE is unset or 'global', behaviour is identical to the
 *   previous (constant) version. No change for existing global installations.
 */

'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const projectRootLib = require('./project-root.js');
const { envPath } = require('./env-path.js');

const HOME = os.homedir();
const NIRVANA_HOME = envPath('NIRVANA_HOME') || HOME;
const join = (...parts) => path.join(...parts);

// ─────────────────────────────────────────────────────────────────────
// Project root + .env detection. What a project is, and the walk, live in
// project-root.js (the one definition, shared with scope.ts, log-paths.js,
// handoff.js, wiki-lint.js, run-ledger.ts, settings.ts, cascade.ts and the
// squad output resolver). This file stays dependency-free otherwise so it is
// loadable from CommonJS callers like activator.js / registry.js without TS.
// ─────────────────────────────────────────────────────────────────────

const isInvalidProjectRoot = projectRootLib.isInvalidProjectRoot;

// Expand $VAR and ${VAR} references using process.env + values seen earlier in
// the same dotenv file. Falls back to the literal `$VAR` text only when no
// substitution is available (preserves user intent for non-env strings).
function expandEnvRefs(value, scope) {
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{([A-Za-z_][\w]*)\}|\$([A-Za-z_][\w]*)/g, (full, braced, bare) => {
    const key = braced || bare;
    if (process.env[key] != null && process.env[key] !== '') return process.env[key];
    if (scope && scope[key] != null && scope[key] !== '') return scope[key];
    return full;
  });
}

function loadDotenv(envPath) {
  if (!fs.existsSync(envPath)) return {};
  const out = {};
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    // Expand $VAR / ${VAR} using process.env + previously seen keys in this file.
    out[k] = expandEnvRefs(v, out);
  }
  return out;
}

// Keys a project's .env uses to point at a library of its own. With one of
// them set, the library indexes describe that library, not the global one.
const LIBRARY_ENV_KEYS = ['SQUADS_DIR', 'SQUADS_LEGACY_DIR', 'BUSINESSES_DIR', 'BUSINESSES_LIBRARY', 'DNA_LIBRARY', 'NIRVANA_HOME'];

/**
 * Whether the library's indexes (the business, squad and clone registries, the
 * routing digest and cards, the catalog, the keyword aliases) belong in the
 * project. They describe the library, not the project: in global scope every
 * project sees the same one, and a copy in each project was ~12 MB of the
 * user's whole library inside a folder that has nothing to do with it, stale
 * the moment the library changed. A project keeps its own when its entities
 * are part of what it sees (project or merge scope), or when a library
 * location is moved, by its .env or by the environment: the index then
 * describes another library and must never be published as the global one.
 */
function projectOwnsLibraryIndex(projectRoot, mode, dotenv) {
  if (!projectRoot) return false;
  if (mode !== 'global') return true;
  const env = dotenv || loadDotenv(path.join(projectRoot, '.env'));
  return LIBRARY_ENV_KEYS.some((k) => env[k] || process.env[k]);
}

function detectScope(opts = {}) {
  if (opts.skipScopeFile) {
    return { mode: opts.mode || 'global', projectRoot: null, dotenv: {} };
  }
  const cwd = opts.cwd || process.cwd();
  const projectRoot = projectRootLib.resolveProjectRoot({ cwd });
  const dotenv = projectRoot ? loadDotenv(path.join(projectRoot, '.env')) : {};
  const cliMode = (() => {
    for (const a of (process.argv || []).slice(2)) {
      if (a.startsWith('--scope=')) return a.slice(8);
    }
    return null;
  })();
  const mode = opts.mode
    || (['project', 'merge', 'global'].includes(cliMode) ? cliMode : null)
    || projectRootLib.resolveScopeMode(projectRoot, process.env, dotenv);
  return { mode, projectRoot, dotenv };
}

// ─────────────────────────────────────────────────────────────────────
// Core resolver
// ─────────────────────────────────────────────────────────────────────

function resolvePaths(opts = {}) {
  const scope = detectScope(opts);
  const { mode, projectRoot, dotenv } = scope;
  // Every key read through cfg() is a path. A value from the environment is
  // expanded, and skipped when it is not absolute (env-path.js); the project's
  // .env was already expanded by loadDotenv above.
  const cfg = (k) => envPath(k) || dotenv[k];

  // Canonical SHARED skills tree + deps. These live in the neutral ~/.nirvana
  // location so every runtime (claude-code, codex, antigravity, hermes) shares
  // ONE copy and the system survives removal of any single runtime — including
  // Claude Code. Falls back to the legacy ~/.claude/skills only while a machine
  // has not migrated yet. Override via NIRVANA_SKILLS_DIR / NIRVANA_DEPS_DIR.
  const nirvanaSkills = join(NIRVANA_HOME, '.nirvana', 'skills');
  const SKILLS_ROOT = cfg('NIRVANA_SKILLS_DIR') || cfg('CLAUDE_SKILLS_DIR')
    || (fs.existsSync(nirvanaSkills) ? nirvanaSkills : join(HOME, '.claude', 'skills'));
  const DEPS_DIR = cfg('NIRVANA_DEPS_DIR') || cfg('DEPS_DIR') || join(NIRVANA_HOME, '.nirvana', 'node_modules');

  // Project-scoped persistence: WHENEVER there is a project root, the run's
  // own history (state, logs, outputs) lives under <project>/.nirvana/,
  // regardless of scope mode, so browsing a project's history is trivial.
  // The library's indexes follow the library instead (see
  // projectOwnsLibraryIndex): in the project when it has entities of its own
  // or another library, in the global location otherwise. `mode` still governs
  // which assets are VISIBLE (squads/businesses/clones) via scope.ts.
  // NIRVANA_HOME is the fallback ONLY when no project root is detected.
  const projectScoped = !!projectRoot;
  const dotNirvana = projectRoot ? join(projectRoot, '.nirvana') : null;

  const projectPath = (sub) => projectScoped ? join(dotNirvana, sub) : null;
  const ownsIndex = projectOwnsLibraryIndex(projectRoot, mode, dotenv);
  const indexPath = (sub) => ownsIndex ? join(dotNirvana, sub) : null;

  const p = {
    HOME,
    NIRVANA_HOME,
    NIRVANA_SCOPE_MODE: mode,
    NIRVANA_PROJECT_ROOT: projectRoot,

    // Source-of-truth dirs (these stay global; scope.ts handles enumeration
    // overlay for project-local squads/businesses)
    SQUADS_DIR:               cfg('SQUADS_DIR')               || join(NIRVANA_HOME, 'squads'),
    SQUADS_LEGACY_DIR:        cfg('SQUADS_LEGACY_DIR')        || join(NIRVANA_HOME, 'squads-legacy-v4'),
    BUSINESSES_DIR:           cfg('BUSINESSES_DIR')           || join(NIRVANA_HOME, 'businesses'),
    BUSINESSES_LIBRARY:       cfg('BUSINESSES_LIBRARY')       || join(NIRVANA_HOME, 'businesses', '_library'),
    DNA_LIBRARY:              cfg('DNA_LIBRARY')              || join(NIRVANA_HOME, 'businesses', '_library', 'dna'),
    // The person's own bots (nrv bot): one folder each, with bot.yaml and SOUL.md.
    BOTS_DIR:                 cfg('BOTS_DIR')                 || join(NIRVANA_HOME, 'bots'),

    // Project-anchored: registry/state/logs follow the project WHENEVER a project
    // root exists (any scope mode — see projectScoped note above). HOME is the
    // fallback only when no project is detected. `mode` governs asset VISIBILITY,
    // not persistence location.
    HARNESS_LOGS_DIR:         cfg('HARNESS_LOGS_DIR')         || projectPath('logs/harness') || join(NIRVANA_HOME, '.harness-logs'),
    MAESTRO_LOGS_DIR:         cfg('MAESTRO_LOGS_DIR')         || projectPath('logs/maestro') || join(NIRVANA_HOME, '.maestro-logs'),

    BUSINESSES_REGISTRY_PATH: cfg('BUSINESSES_REGISTRY_PATH') || indexPath('.businesses-registry.json') || join(NIRVANA_HOME, '.businesses-registry.json'),
    SQUADS_REGISTRY_PATH:     cfg('SQUADS_REGISTRY_PATH')     || indexPath('.squads-registry.json')     || join(NIRVANA_HOME, '.squads-registry.json'),

    // Compact routing digest (routing-360 Phase 3.1): one pipe-delimited file
    // summarizing all three registries for the agentic router. Lives next to
    // the registries: project scope → <project>/.nirvana/; global scope →
    // ~/.nirvana/ (beside the mind-clones registry). Built by
    // harness/scripts/build-routing-digest.ts.
    ROUTING_DIGEST_PATH:      cfg('ROUTING_DIGEST_PATH')      || indexPath('.routing-digest.md')        || join(NIRVANA_HOME, '.nirvana', '.routing-digest.md'),
    // What the orchestrator reads to find out WHAT EXISTS: every business and
    // squad, slug and full description, nothing else. Written by `nrv index`
    // so it is a stable file at a fixed path rather than the output of two
    // commands — a stable file is what a provider's prompt cache can hold
    // across sessions, and on a maintainer-sized library that is the whole
    // difference between paying for the survey once and paying every run.
    CATALOG_PATH:             cfg('CATALOG_PATH')             || indexPath('.catalog.md')               || join(NIRVANA_HOME, '.nirvana', '.catalog.md'),

    // Cross-language alias groups, emitted next to the digest by the same
    // builder and read by router.js Stage 2.7 arm (b).
    //
    // It had no constant. The writer derived it from the digest's directory and
    // the reader derived it from the squads registry's — the same directory in
    // project scope, and two different ones in global, where the registry sits
    // at ~/ and the digest at ~/.nirvana/. So on every global install, which is
    // every buyer, the file was written where nothing looked for it and the
    // cross-language bridge was dead code. A PT brief against an EN-declared
    // squad never got its coverage lift, and the degradation is silent by
    // design (absence is treated as normal).
    KEYWORD_ALIASES_PATH:     cfg('KEYWORD_ALIASES_PATH')     || indexPath('.keyword-aliases.json')     || join(NIRVANA_HOME, '.nirvana', '.keyword-aliases.json'),

    SQUADS_STATE_DIR:         cfg('NIRVANA_STATE_DIR')        || projectPath('state/squads')              || join(NIRVANA_HOME, '.nirvana', 'squads-state'),

    // Scope-aware authoritative state DB. Race-prone surfaces (audit, gates,
    // decisions) live here. See ~/.nirvana/skills/_shared/lib/state-db.js.
    STATE_DB:                 cfg('NIRVANA_STATE_DB')         || projectPath('state.db')                  || join(NIRVANA_HOME, '.nirvana', 'state.db'),

    PROJECTS_OUTPUT_DIR:      cfg('PROJECTS_OUTPUT_DIR')      || projectPath('outputs')                   || '.projects-outputs',

    // Constants (not scope-aware): always live in HOME
    CLAUDE_CONFIG_DIR:        cfg('CLAUDE_CONFIG_DIR')        || join(HOME, '.claude'),
    CLAUDE_AGENTS_DIR:        cfg('CLAUDE_AGENTS_DIR')        || join(HOME, '.claude', 'agents'),

    // Canonical shared skills tree + deps (neutral ~/.nirvana location). Every
    // runtime symlinks to SKILLS_ROOT; DEPS_DIR holds the single node_modules.
    // CLAUDE_SKILLS_DIR is kept as a back-compat alias of SKILLS_ROOT so legacy
    // consumers automatically follow the new location.
    SKILLS_ROOT,
    DEPS_DIR,
    CLAUDE_SKILLS_DIR:        SKILLS_ROOT,
  };

  p.MAESTRO_DIR = cfg('MAESTRO_DIR') || join(p.SQUADS_DIR, 'business-nirvana-maestro');

  return p;
}

// Default export: scope-aware paths resolved against current cwd / env
const defaultPaths = resolvePaths();

// Plain object resolved ONCE at require time against the current cwd/scope.
// This is correct for short-lived `bun script.ts` runs invoked from the
// project cwd: the snapshot matches the process's scope for its whole life.
// It does NOT re-resolve — a long-lived process that changes cwd or scope
// must call resolvePaths() again (or bun-helpers.invalidatePathsCache()) to
// pick up the new scope; reading keys off this export will keep returning
// the values captured at require time.
module.exports = defaultPaths;
module.exports.resolvePaths = resolvePaths;
module.exports.detectScope = detectScope;
module.exports.projectOwnsLibraryIndex = projectOwnsLibraryIndex;
