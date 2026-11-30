#!/usr/bin/env bun
/**
 * nrv license — OFFLINE license verifier + opt-in activation.
 *
 * Verifies the per-buyer PROVENANCE.json (Ed25519 signature) against the PUBLIC
 * key embedded below. It is SOFT by design: it never blocks use of the system —
 * it only reports the copy's provenance. Activation (`nrv license activate`)
 * binds this machine to the license (seat soft-gate on the server) and unlocks
 * updates/support; offline use always stays unrestricted.
 *
 * Commands:
 *   nrv license            → shows the provenance + signature status
 *   nrv license verify     → same (exit 3 only if the signature is tampered)
 *   nrv license check      → status + online heartbeat (warning-only, never blocks)
 *   nrv license activate [--label "<name>"]  → binds this machine (online)
 *
 * `--pack <slug>` reads that pack's own license (~/.nirvana-license/packs/<slug>/)
 * before the single legacy file (license-store.ts).
 */
import { createPublicKey, createHash, verify as edVerify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync, realpathSync } from "node:fs";
import { homedir, hostname, platform, arch } from "node:os";
import { join, dirname, resolve } from "node:path";
import { findProvenance as findStoredProvenance, GENESIS_EDITION, isPackSlug, packLicenseDir, provenanceEdition } from "../lib/license-store.ts";

// Nirvana's PUBLIC key (Ed25519 pair; the PRIVATE one lives only on the production VPS).
// Safe to embed: it only serves to VERIFY signatures, never to sign.
const PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAG1dxalg75kA0W8orZ1gdJQB8MlJiQLcxucuYASpQVZM=
-----END PUBLIC KEY-----
`;

const ACTIVATE_URL =
  process.env.NIRVANA_ACTIVATE_URL || "https://squads.sh/api/nirvana/activate";
const VALIDATE_URL =
  process.env.NIRVANA_VALIDATE_URL || "https://squads.sh/api/nirvana/validate";
const LICENSE_DIR = join(homedir(), ".nirvana-license");
const STORE_PROV = join(LICENSE_DIR, "PROVENANCE.json");
const STORE_ACT = join(LICENSE_DIR, "activation.json");

const RED = "\x1b[1;38;2;230;57;53m";
const DIM = "\x1b[2m";
const GRN = "\x1b[32m";
const YEL = "\x1b[33m";
const RST = "\x1b[0m";

const PROV_FIELDS = [
  "product", "edition", "version", "license_key",
  "watermark_id", "buyer_email", "buyer_name", "issued_at",
];

// `--pack <slug>`: that pack's own license comes before the legacy file.
const PACK = (() => {
  const i = process.argv.indexOf("--pack");
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return isPackSlug(v) ? v : null;
})();

function findProvenance(): string | null {
  return findStoredProvenance(PACK);
}

type VStatus = "valid" | "invalid" | "unsigned" | "absent";
interface VResult { status: VStatus; data?: Record<string, unknown>; path?: string }

function verifyProvenance(): VResult {
  const p = findProvenance();
  if (!p) return { status: "absent" };
  let prov: Record<string, unknown>;
  try {
    prov = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return { status: "absent", path: p };
  }
  const sig = prov.signature;
  if (typeof sig !== "string" || !sig.includes(".")) {
    return { status: "unsigned", data: prov, path: p };
  }
  try {
    const [body, sigB64] = sig.split(".");
    const pub = createPublicKey(PUBLIC_KEY_PEM);
    const ok = edVerify(null, Buffer.from(body, "utf8"), pub, Buffer.from(sigB64, "base64url"));
    if (!ok) return { status: "invalid", data: prov, path: p };
    // The signed payload must match the displayed fields (anti cover-swap).
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    for (const f of PROV_FIELDS) {
      if (JSON.stringify(payload[f]) !== JSON.stringify(prov[f])) {
        return { status: "invalid", data: prov, path: p };
      }
    }
    return { status: "valid", data: prov, path: p };
  } catch {
    return { status: "invalid", data: prov, path: p };
  }
}

/** How the machine is named on squads.sh/dashboard/machines: its own name and system. */
function machineLabel(): string {
  const os = ({ darwin: "macOS", win32: "Windows", linux: "Linux" } as Record<string, string>)[platform()] ?? platform();
  return `${hostname().replace(/\.local$/i, "")} · ${os}`;
}

function machineId(): string {
  return createHash("sha256")
    .update(`${hostname()}|${platform()}|${arch()}|${homedir()}`)
    .digest("hex")
    .slice(0, 32);
}

function printStatus(v: VResult): void {
  console.log(`\n${RED}Nirvana-OS — License${RST}`);
  if (v.status === "absent") {
    console.log(`  ${DIM}No PROVENANCE.json — unprovenanced copy (use is not restricted).${RST}`);
    console.log(`  ${DIM}Bought a pack? Run "bun setup.ts" from inside the unzipped folder.${RST}\n`);
    return;
  }
  const d = (v.data || {}) as Record<string, string>;
  const who = d.buyer_name || d.buyer_email || "—";
  console.log(`  Licensed to:     ${who}${d.buyer_email ? ` <${d.buyer_email}>` : ""}`);
  console.log(`  Key:             ${d.license_key || "—"}`);
  console.log(`  Copy (id):       ${d.watermark_id || "—"}`);
  console.log(`  Edition/version: ${d.edition || "—"} ${d.version || ""}`.trimEnd());
  if (d.issued_at) console.log(`  Issued at:       ${d.issued_at}`);
  const sig =
    v.status === "valid" ? `${GRN}VALID${RST}` :
    v.status === "unsigned" ? `${YEL}unsigned${RST}` :
    `${YEL}INVALID (does not match the official key)${RST}`;
  console.log(`  Signature:       ${sig}`);
  console.log(`  This machine:    ${machineLabel()}, code ${machineId().slice(0, 8)} ${DIM}(the code shown on squads.sh/dashboard/machines)${RST}`);
  if (existsSync(STORE_ACT)) {
    try {
      const a = JSON.parse(readFileSync(STORE_ACT, "utf8"));
      const mid = typeof a.machine_id === "string" ? a.machine_id.slice(0, 8) : "?";
      console.log(`  Activation:      active (machine ${mid}…)`);
    } catch {
      console.log(`  Activation:      not activated  ${DIM}(nrv license activate)${RST}`);
    }
  } else {
    console.log(`  Activation:      not activated  ${DIM}(nrv license activate — unlocks updates/support; offline stays free)${RST}`);
  }
  console.log("");
}

async function activate(label?: string): Promise<number> {
  const v = verifyProvenance();
  const key = (v.data?.license_key as string) || "";
  if (v.status === "absent" || !key) {
    console.log(`\n${YEL}No PROVENANCE.json with a license key — nothing to activate.${RST}`);
    console.log(`${DIM}Run "bun setup.ts" from inside the pack folder.${RST}\n`);
    return 1;
  }
  if (v.status === "invalid") {
    console.log(`\n${YEL}Invalid PROVENANCE signature — activation aborted.${RST}\n`);
    return 1;
  }
  const mid = machineId();
  const payload = { license_key: key, machine_id: mid, machine_label: label || machineLabel() };
  try {
    const res = await fetch(ACTIVATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const json: Record<string, unknown> = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (json.error as string) || `HTTP ${res.status}`;
      console.log(`\n${YEL}Activation did not complete: ${msg}.${RST} ${DIM}(offline use stays available)${RST}\n`);
      return 0; // soft: never hard-fails
    }
    mkdirSync(LICENSE_DIR, { recursive: true });
    writeFileSync(
      STORE_ACT,
      JSON.stringify({ ...json, machine_id: mid, activated_at: new Date().toISOString() }, null, 2) + "\n",
    );
    console.log(`\n${GRN}Machine activated.${RST} License ${key} bound (label: ${payload.machine_label}).`);
    console.log(`${DIM}Token saved at ${STORE_ACT}. Offline use stays available.${RST}\n`);
    return 0;
  } catch (e) {
    console.log(`\n${YEL}No connection to activate right now${RST} ${DIM}(${(e as Error).message}). Run "nrv license activate" later.${RST}\n`);
    return 0;
  }
}

// Online heartbeat — best-effort, WARNING-only. Confirms with the server that the
// license is still active (catches chargebacks/revocations/unlicensed copies).
// It NEVER blocks: network down, offline or inactive, use stays unrestricted.
async function check(): Promise<number> {
  const v = verifyProvenance();
  printStatus(v);
  const key = (v.data?.license_key as string) || "";
  if (v.status === "absent" || !key) return 0; // free edition / no license — nothing to check
  if (v.status === "invalid") {
    console.log(`  ${YEL}⚠ Invalid signature — this copy does not match an official license.${RST}\n`);
  }
  try {
    const res = await fetch(VALIDATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ license_key: key, machine_id: machineId(), machine_label: machineLabel() }),
    });
    const json: Record<string, unknown> = await res.json().catch(() => ({}));
    if (json.ok === true) {
      console.log(`  ${GRN}✓ License active on the server.${RST}\n`);
    } else {
      const st = (json.status as string) || `HTTP ${res.status}`;
      console.log(`  ${YEL}⚠ This license is not active on the server (${st}).${RST}`);
      console.log(`  ${DIM}If you bought it, contact support: unlicensed copies get no updates and no support.${RST}`);
      console.log(`  ${DIM}Offline use is NOT blocked.${RST}\n`);
    }
  } catch {
    /* offline / network unavailable — silent, soft */
  }
  return 0; // soft by design — never hard-fails
}

/**
 * Install a PROVENANCE.json into the license store.
 *
 * Until now the ONLY way to get a license in place was `bun setup.ts` — the
 * whole pack installer — because that is where the copy lives. A buyer whose
 * license never landed (setup run from a folder without the file, or run as a
 * different user, or never run at all) had to re-run an installer to copy one
 * small file. Windows buyer on 2026-08-14 hit exactly that.
 *
 * Given no path, it looks where a downloaded pack actually sits. Verification
 * comes after the copy and never blocks it: a file that fails signature checking
 * is still the file the buyer paid for, and telling them it is unsigned is more
 * useful than refusing to move it.
 */
async function install(explicit?: string): Promise<number> {
  const searched: string[] = [];
  const candidates: string[] = [];
  if (explicit) {
    // A folder is as good as a file — buyers paste the pack directory.
    candidates.push(explicit, join(explicit, "PROVENANCE.json"));
  } else {
    const home = homedir();
    for (const dir of [process.cwd(), join(home, "Downloads"), join(home, "Desktop"), home]) {
      candidates.push(join(dir, "PROVENANCE.json"));
      // One level down: ~/Downloads/nirvana-os-<pack>/PROVENANCE.json
      try {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          // Skip the store itself: it matches /nirvana/ and would make the
          // command "find" what it is trying to install, then copy it onto
          // itself and report success on a no-op.
          if (!e.isDirectory() || join(dir, e.name) === LICENSE_DIR) continue;
          if (/nirvana|pack/i.test(e.name)) candidates.push(join(dir, e.name, "PROVENANCE.json"));
        }
      } catch { /* unreadable dir — skip */ }
    }
  }

  let src: string | null = null;
  for (const c of candidates) {
    searched.push(c);
    try { if (existsSync(c) && statSync(c).isFile()) { src = c; break; } } catch { /* keep looking */ }
  }

  if (!src) {
    console.log(`\n${YEL}No PROVENANCE.json found.${RST}`);
    console.log(`${DIM}Searched in:${RST}`);
    for (const c of searched.slice(0, 8)) console.log(`${DIM}  ${c}${RST}`);
    if (searched.length > 8) console.log(`${DIM}  … and ${searched.length - 8} more${RST}`);
    console.log(`\n${DIM}It ships inside the purchase zip, next to setup.ts. Point at it directly:${RST}`);
    console.log(`${DIM}  nrv license install <path-to-PROVENANCE.json>${RST}`);
    console.log(`${DIM}  nrv license install <pack-folder>${RST}\n`);
    return 1;
  }

  // "Already installed" has two shapes, and only one of them is about paths.
  //
  //  - Same FILE: realpath, not resolve — on macOS /tmp is a symlink to
  //    /private/tmp, so two spellings of one file compare unequal and the copy
  //    would run on itself.
  //  - Same CONTENT: the pack folder is still on disk after the first install,
  //    so a second run finds the original again. Re-copying it is harmless, but
  //    reporting "installed" for a no-op tells the buyer something happened
  //    when nothing did.
  //
  // The same file is also kept as the pack's own license, under the edition it
  // names (license-store.ts), so a second pack's install does not take it away.
  const packDir = (() => {
    try { return packLicenseDir(String(JSON.parse(readFileSync(src, "utf8")).edition ?? ""), homedir()); }
    catch { return null; }
  })();
  const samePath = (a: string, b: string) => {
    try { return realpathSync(a) === realpathSync(b); } catch { return resolve(a) === resolve(b); }
  };
  const sameAs = (store: string) => {
    try {
      if (realpathSync(src) === realpathSync(store)) return true;
      return existsSync(store) && readFileSync(src, "utf8") === readFileSync(store, "utf8");
    } catch { return false; }
  };
  const ownStore = packDir ? join(packDir, "PROVENANCE.json") : null;
  // A Genesis Circle key in the legacy file unlocks every pack, and older
  // engines read only that file: another pack's license never replaces it.
  const keepLegacy = Boolean(packDir) && provenanceEdition(STORE_PROV) === GENESIS_EDITION && provenanceEdition(src) !== GENESIS_EDITION;
  const same = (keepLegacy || sameAs(STORE_PROV)) && (!ownStore || sameAs(ownStore));
  if (same) {
    console.log(`${DIM}Already installed at ${keepLegacy && ownStore ? ownStore : STORE_PROV}.${RST}`);
    return 0;
  }

  try {
    const notice = join(dirname(src), "LICENSE.txt");
    for (const dir of [packDir, keepLegacy ? null : LICENSE_DIR]) {
      if (!dir) continue;
      const dest = join(dir, "PROVENANCE.json");
      mkdirSync(dir, { recursive: true });
      if (!sameAs(dest)) copyFileSync(src, dest);
      if (existsSync(notice) && !samePath(notice, join(dir, "LICENSE.txt"))) copyFileSync(notice, join(dir, "LICENSE.txt"));
    }
  } catch (e: any) {
    console.error(`\n${RED}Could not write to ${STORE_PROV}: ${e?.message ?? e}${RST}`);
    console.error(`${DIM}Run as the same user who will use the system (an elevated terminal has a different profile).${RST}\n`);
    return 1;
  }

  console.log(`${GRN}✓${RST} license installed: ${src} → ${keepLegacy && ownStore ? ownStore : STORE_PROV}`);
  if (keepLegacy) console.log(`${DIM}The Genesis Circle license at ${STORE_PROV} was kept: it covers every pack.${RST}`);
  // Report what it is, without gatekeeping: an unsigned copy is still theirs.
  printStatus(verifyProvenance());
  console.log(`${DIM}Now "nrv update <pack>" can find the license.${RST}`);
  return 0;
}

const sub = process.argv[2] && process.argv[2] !== "--pack" ? process.argv[2] : "status";
if (sub === "install") {
  const arg = process.argv[3];
  process.exit(await install(arg && !arg.startsWith("-") ? arg : undefined));
} else if (sub === "check") {
  process.exit(await check());
} else if (sub === "activate") {
  const li = process.argv.indexOf("--label");
  const label = li >= 0 ? process.argv[li + 1] : undefined;
  process.exit(await activate(label));
} else if (["status", "verify", "show", "whoami", ""].includes(sub)) {
  const v = verifyProvenance();
  printStatus(v);
  process.exit(v.status === "invalid" ? 3 : 0);
} else {
  console.log('usage: nrv license [status|verify|check|install [<path>]|activate [--label "<name>"]] [--pack <slug>]');
  process.exit(2);
}
