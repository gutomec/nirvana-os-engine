'use strict';
// install-line.js — what a `dependencies.yaml` install entry really is.
// Shared by the activator, which shows these lines instead of running them,
// and by the squad verifier, which flags them where the squad is written.

const URL_IN_COMMAND = /https?:\/\/[^\s'"|)>]+/i;

const PLATFORM_ALIASES = {
  darwin: ['darwin', 'macos', 'mac', 'osx'],
  linux: ['linux'],
  win32: ['win32', 'windows', 'win'],
};

/** The value a per-platform map holds for this platform, under its own key or an alias. */
function forPlatform(map, platform = process.platform) {
  if (typeof map === 'string') return map;
  if (!map || typeof map !== 'object') return null;
  for (const key of PLATFORM_ALIASES[platform] || [platform]) {
    if (typeof map[key] === 'string' && map[key].trim()) return map[key].trim();
  }
  return null;
}

const OPENS_A_PAGE = /^\s*(?:open|xdg-open|start(?:\s+"")?|explorer(?:\.exe)?|cmd(?:\.exe)?\s+\/c\s+start)\s+["']?https?:\/\//i;
const DOES_NOTHING = /^\s*(?:true|:|exit\s+0)\s*$/i;
const ONLY_ECHOES = /^\s*echo\s+(?:"[^"`$]*"|'[^']*'|[^;&|`$()"']*)\s*$/i;

/**
 * The instruction an install line stands for when it installs nothing: a line
 * that only opens a page, a no-op, or a lone echo. null for a real command.
 */
function manualInstruction(cmd) {
  if (typeof cmd !== 'string') return null;
  const line = cmd.trim();
  if (OPENS_A_PAGE.test(line)) {
    const url = (line.match(URL_IN_COMMAND) || [null])[0];
    const rest = line.replace(OPENS_A_PAGE, 'https://').replace(url || '', '').trim();
    return rest ? `${url} ${rest}` : `download it from ${url}`;
  }
  if (DOES_NOTHING.test(line)) return '';
  if (ONLY_ECHOES.test(line)) return line.replace(/^\s*echo\s+/i, '').replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  return null;
}

// Words a command line almost never holds and an English instruction almost always does.
const PROSE_WORDS = /^(?:the|and|with|your|using|then|into|from|for|to|a|an|it|on|in|of|or|you|this|that)$/i;
const SHELL_SYNTAX = /(?:^|\s)-{1,2}[A-Za-z]|[|;&$`<>=]/;

/**
 * True when a line reads as an instruction to a person rather than a command:
 * five or more words, two or more of them common English words, and no flag,
 * pipe, redirect, variable or assignment. A shell runs such a line, and when its
 * first word happens to be a program (`make sure…`, `install…`) it runs that.
 */
function readsAsSentence(cmd) {
  if (typeof cmd !== 'string') return false;
  const line = cmd.trim();
  if (SHELL_SYNTAX.test(line)) return false;
  const words = line.split(/\s+/);
  if (words.length < 5) return false;
  const prose = new Set(words.map(w => w.replace(/[.,:;!?…]+$/, '').toLowerCase()).filter(w => PROSE_WORDS.test(w)));
  return prose.size >= 2;
}

/** Every platform key a per-platform map uses that no alias names. */
function unknownPlatformKeys(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  const known = new Set(Object.values(PLATFORM_ALIASES).flat());
  return Object.keys(map).filter(k => !known.has(k));
}

/** Keys that work only on engines from 0.19.11 on; the canonical spelling works everywhere. */
function aliasPlatformKeys(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.keys(map).filter(k => ['macos', 'mac', 'osx', 'windows', 'win'].includes(k));
}

module.exports = { PLATFORM_ALIASES, forPlatform, manualInstruction, readsAsSentence, unknownPlatformKeys, aliasPlatformKeys };
