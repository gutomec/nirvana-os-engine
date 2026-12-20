'use strict';
/**
 * library-links.js: an entry of a library folder that is a link.
 *
 * A project that keeps to its own library uses a squad, a business or a
 * mind-clone of the computer's library by a link to it in its `.nirvana/`
 * folder, so there is one copy and every update reaches the project. The link
 * becomes the folder it points at where the library is READ, and only there:
 * from then on the entry is the same folder it is in global scope, with the
 * same paths in the prompts, the same access for a runtime that compares real
 * paths, the same memory and the same environment.
 *
 * CommonJS, like project-root.js, for the registry of the squads.
 */
const fs = require('node:fs');
const path = require('node:path');

/**
 * The folder behind `full`, and the link when it is one. Null when it is not a
 * folder, or a link to one that is gone: a library with a dead link in it is
 * read as if the link were not there.
 *
 * Asked of the filesystem and never of a Dirent: a symbolic link to a folder is
 * not a directory for `readdir`, which is how a linked squad used to be listed
 * and never indexed.
 *
 * @param {string} full
 * @returns {{dir: string, link?: string} | null}
 */
function entryFolder(full) {
  try {
    if (!fs.statSync(full).isDirectory()) return null;
    return fs.lstatSync(full).isSymbolicLink() ? { dir: fs.realpathSync(full), link: full } : { dir: full };
  } catch {
    return null;
  }
}

/** Whether `full` is a link, its folder there or not. A Windows junction is one. */
function isLink(full) {
  try { return fs.lstatSync(full).isSymbolicLink(); } catch { return false; }
}

/** The entries of `root` that are folders, links followed, as the disk lists them. Empty when `root` cannot be read. */
function entryFolders(root) {
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const found = entryFolder(path.join(root, name));
    if (found) out.push({ name, ...found });
  }
  return out;
}

/**
 * Whether a folder is somewhere other than the computer's library: a link can
 * lead to a squad kept elsewhere, a folder of its own or another project's.
 * Both by their real path, since the library itself may be reached by a link.
 *
 * @param {string} dir
 * @param {string} libraryRoot
 */
function isOutside(dir, libraryRoot) {
  const real = (at) => { try { return fs.realpathSync(at); } catch { return path.resolve(at); } };
  const inside = path.relative(real(libraryRoot), real(dir));
  return inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
}

module.exports = { entryFolder, entryFolders, isLink, isOutside };
