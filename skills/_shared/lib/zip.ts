// zip.ts — the zip format, written and read by hand.
//
// The engine writes zips without a program: `node:zlib` is in Bun, so a server
// with no `python3`, `zip` or `tar` can still hand out an archive. The run
// archive of the HTTP API (serve/archive.ts) wrote its own; blueprints write
// and read them too, so the format lives here once.
//
// Reading is deliberately strict, because a zip a person installs can come
// from anyone: an entry whose path is absolute, climbs with `..`, uses a
// backslash or a drive letter, or is a symbolic link is refused, every entry's
// CRC is checked, and the total size is bounded. Zip64, encryption and any
// compression other than stored and deflate are refused, never guessed.
import { deflateRawSync, inflateRawSync } from "node:zlib";

/** CRC-32, the one the zip format wants. Table built once, on first use. */
let CRC_TABLE: Uint32Array | null = null;
export function crc32(buf: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** MS-DOS date/time, which is what a local file header carries. */
function dosStamp(d: Date): { time: number; date: number } {
  // The format cannot express a year before 1980; clamp rather than write a
  // negative field that some extractors read as garbage.
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2)),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export interface ZipEntry {
  /** Path inside the archive, always with forward slashes. */
  name: string;
  data: Uint8Array;
  mtime?: Date;
  /** Unix permission bits (e.g. 0o755). Given, the entry says it was made on
   *  Unix so an extractor keeps the executable bit; absent, a readable file. */
  mode?: number;
}

/**
 * Zip64 is not implemented, so the classic ceilings apply: 65,535 entries and
 * 4 GiB. A run that exceeds either gets a refusal with the real number in it,
 * never a truncated archive that only fails when the client opens it.
 */
const MAX_ENTRIES = 65_535;
const MAX_BYTES = 0xffff_ffff;

export function writeZip(entries: ZipEntry[]): Uint8Array {
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`archive_too_many_files: ${entries.length} entries, the zip format this server writes holds ${MAX_ENTRIES}`);
  }
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data);
    // Deflate unless it makes the entry bigger, which happens on tiny or
    // already-compressed files (png, pdf, mp4). Storing those is both smaller
    // and faster to read back.
    const deflated = e.data.length ? deflateRawSync(e.data, { level: 6 }) : Buffer.alloc(0);
    const store = deflated.length >= e.data.length;
    const body = store ? Buffer.from(e.data) : deflated;
    const { time, date } = dosStamp(e.mtime ?? new Date());

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 filenames
    local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);       // no extra field
    nameBytes.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBytes.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.mode === undefined ? 20 : (3 << 8) | 20, 4); // version made by (3 = Unix, so its mode bits count)
    cd.writeUInt16LE(20, 6);          // version needed
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(store ? 0 : 8, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBytes.length, 28);
    cd.writeUInt16LE(0, 30);          // extra
    cd.writeUInt16LE(0, 32);          // comment
    cd.writeUInt16LE(0, 34);          // disk
    cd.writeUInt16LE(0, 36);          // internal attrs
    cd.writeUInt32LE((((e.mode === undefined ? 0o644 : 0o100000 | (e.mode & 0o777)) << 16) >>> 0), 38); // external attrs: a regular file
    cd.writeUInt32LE(offset, 42);
    nameBytes.copy(cd, 46);

    locals.push(local, body);
    central.push(cd);
    offset += local.length + body.length;
    if (offset > MAX_BYTES) throw new Error("archive_too_large: over 4 GiB, which the zip format this server writes cannot address");
  }

  const cdBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, cdBytes, end]);
}

/** A file read back from a zip: its safe relative path, its bytes and, when
 *  the archive was made on Unix, its permission bits. */
export interface ReadZipEntry { name: string; data: Buffer; mode?: number }

/** The most a zip may unpack to before it is refused as a bomb. */
const MAX_UNPACKED = 1024 * 1024 * 1024;

/** Why an entry name may not be written to disk, or null when it may. */
export function unsafeZipName(name: string): string | null {
  if (!name) return "an empty name";
  if (name.includes("\\")) return "a backslash";
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) return "an absolute path";
  if (name.split("/").some((seg) => seg === "..")) return "a '..' segment";
  if (name.includes("\0")) return "a NUL byte";
  return null;
}

/**
 * Every file of the zip in `buf`. Directory entries and macOS `__MACOSX/`
 * sidecars are skipped; anything unsafe or unreadable throws with the entry's
 * name and the reason.
 */
export function readZip(buf: Buffer): ReadZipEntry[] {
  // The end-of-central-directory record sits in the last 22 bytes plus a
  // comment of at most 64 KiB.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip file (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new Error("zip64 archives are not supported");
  if (cdOffset + cdSize > buf.length) throw new Error("truncated zip file");

  const out: ReadZipEntry[] = [];
  let total = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip central directory");
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || name.startsWith("__MACOSX/")) continue;
    const unsafe = unsafeZipName(name);
    if (unsafe) throw new Error(`zip entry "${name}" has ${unsafe}`);
    if (flags & 0x1) throw new Error(`zip entry "${name}" is encrypted`);
    if (compSize === 0xffffffff || size === 0xffffffff) throw new Error("zip64 archives are not supported");
    const unix = (madeBy >> 8) === 3;
    const mode = unix ? (external >>> 16) : undefined;
    if (mode !== undefined && (mode & 0o170000) === 0o120000) throw new Error(`zip entry "${name}" is a symbolic link`);
    total += size;
    if (total > MAX_UNPACKED) throw new Error(`zip unpacks to more than ${MAX_UNPACKED} bytes`);

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`zip entry "${name}" has a corrupt local header`);
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`zip entry "${name}" uses compression method ${method}, which is not supported`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`zip entry "${name}" is corrupt (size or CRC mismatch)`);
    out.push({ name, data, ...(mode !== undefined && (mode & 0o777) ? { mode: mode & 0o777 } : {}) });
  }
  return out;
}
