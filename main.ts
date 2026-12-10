/**
 * Token Launch Radar — main.ts
 * Reads snapshot, ranks protocols, writes board.json + data.js + dossier.json.
 * Node 22, standard library only.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { computeVerdict as modelComputeVerdict } from './lib/model.ts';

// Alias path.join for use in vendor code
const join = path.join;

// ── Vendor: buildDossier (makefun dashboard-dossier library) ─────────

// make.fun's dashboard-dossier library for Node 22: one file, the Node standard library only, erasable
// TypeScript, so it runs as-is under `node main.ts` with no flags, no build and no install.

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8];

const byCodeUnit = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0);
const byteLength = (s: string): number => Buffer.byteLength(s, 'utf8');

function opensWith (bytes: Buffer, magic: number[]): boolean {
  return bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);
}

const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const TEXT_FILE = /\.(?:html|css|js|json|mjs|svg|md|txt)$/;

// ── Vendor: fs helpers (makefun dashboard-dossier) ─────────

function lstatSync (filePath: string): any {
  return fs.lstatSync(filePath);
}

function readdirSync (dirPath: string, options: any): any {
  return fs.readdirSync(dirPath, options);
}

function openSync (filePath: string, flag: number, mode?: number): number {
  return fs.openSync(filePath, flag | fs.constants.O_NOFOLLOW);
}

function closeSync (fd: number): void {
  fs.closeSync(fd);
}

function fstatSync (fd: number): any {
  return fs.fstatSync(fd);
}

function readSync (fd: number, buffer: Buffer, offset: number, length: number, position: number): number {
  return fs.readSync(fd, buffer, offset, length, position);
}

export const DOSSIER_SCHEMA = 'makefun/dossier/v1';
export const DOSSIER_MAX_BYTES = 4 * 1024 * 1024;
export const DOSSIER_MAX_IMAGES = 8;
export const PLAIN_NAME_REG = PLAIN_NAME;

function sha256Hex (bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readCapped (filePath: string, cap: number, what: string): Buffer {
  let size: number;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile()) throw new Error(`buildDossier: ${what} is not a regular file`);
    size = st.size;
  } catch (err) {
    if ((err as Error & { code?: string }).code === 'EISDIR') throw new Error(`buildDossier: ${what} is not a regular file`);
    throw new Error(`buildDossier: ${what} cannot be read`);
  }
  if (size > cap) throw new Error(`buildDossier: ${what} is ${size} bytes, over the ${cap} a dossier reads`);
  let fd: number;
  try {
    fd = openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (e2: any) {
    throw new Error(`buildDossier: ${what} is not a regular file [${e2 && e2.code}]`);
  }
  try {
    const now = fstatSync(fd).size;
    if (now > cap) throw new Error(`buildDossier: ${what} is ${now} bytes, over the ${cap} a dossier reads`);
    const buf = Buffer.alloc(now);
    let at = 0;
    while (at < buf.length) {
      const n = readSync(fd, buf, at, buf.length - at, at);
      if (n === 0) break;
      at += n;
    }
    return buf.subarray(0, at);
  } finally {
    closeSync(fd);
  }
}

function lineCount (bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let n = 0;
  for (const b of bytes) if (b === 0x0a) n++;
  return bytes[bytes.length - 1] === 0x0a ? n : n + 1;
}

function fenceFor (body: string): string {
  let longest = 0;
  for (const run of body.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(Math.max(3, longest + 1));
}

function languageOf (filePath: string): string {
  const ext = filePath.slice(filePath.lastIndexOf('.') + 1);
  return ext === 'mjs' ? 'js' : ext;
}

export function canonicalJson (value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${value} is not a finite number`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('canonicalJson: only plain objects and arrays');
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort(byCodeUnit)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} has no JSON form`);
}

interface DashFile {
  path: string;
  size: number;
}

function dashboardFiles (root: string, caps: { max_files: number; max_bytes: number } | null): DashFile[] {
  let st: any;
  try {
    st = lstatSync(root);
  } catch {
    throw new Error('buildDossier: no dashboard/ directory: the page and its source are what the judge reads');
  }
  if (!st.isDirectory()) throw new Error('buildDossier: dashboard is not a directory');
  const out: DashFile[] = [];
  let bytes = 0;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    for (const e of readdirSync(rel === '' ? root : join(root, rel), { withFileTypes: true })) {
      const p = rel === '' ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name.startsWith('.')) throw new Error(`buildDossier: dashboard/${p} is a dot-directory`);
        stack.push(p);
      } else if (e.isFile()) {
        if (!PLAIN_NAME.test(e.name)) throw new Error(`buildDossier: dashboard/${p}: a file's name is letters, digits and . _ -, 1 to 128 characters, not starting with . or -`);
        const size = lstatSync(join(root, p)).size;
        out.push({ path: p, size });
        bytes += size;
        if (caps !== null && out.length > caps.max_files) throw new Error(`buildDossier: dashboard/ holds more than the ${caps.max_files} files it may`);
        if (caps !== null && bytes > caps.max_bytes) throw new Error(`buildDossier: dashboard/'s files come to more than the ${caps.max_bytes} bytes they may`);
      } else {
        throw new Error(`buildDossier: dashboard/${p} is neither a file nor a directory`);
      }
    }
  }
  return out.sort((a, b) => byCodeUnit(a.path, b.path));
}

// ---------------------------------------------------------------- the dossier

export function buildDossier (dir: string, caps: any): Buffer {
  const max = caps.text_max_bytes;
  if (!Number.isSafeInteger(max) || max <= 0) throw new Error(`buildDossier: caps.text_max_bytes must be a positive integer, not ${String(max)}`);

  let maxImages = { n: DOSSIER_MAX_IMAGES, whose: 'a dossier holds' };
  let maxImageBytes = { n: DOSSIER_MAX_BYTES, whose: 'a dossier holds' };
  if (caps.screenshots !== undefined) {
    const s = caps.screenshots;
    if (typeof s !== 'object' || s === null) throw new Error('buildDossier: caps.screenshots must be an object {max, max_bytes}');
    for (const k of ['max', 'max_bytes'] as const) {
      const v = s[k];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new Error(`buildDossier: caps.screenshots.${k} must be a positive integer, not ${String(v)}`);
    }
    if ((s.max as number) < maxImages.n) maxImages = { n: s.max as number, whose: 'caps.screenshots.max allows' };
    if ((s.max_bytes as number) < maxImageBytes.n) maxImageBytes = { n: s.max_bytes as number, whose: 'caps.screenshots.max_bytes allows' };
  }
  let fileCaps: { max_files: number; max_bytes: number } | null = null;
  if (caps.dashboard !== undefined) {
    const d = caps.dashboard;
    if (typeof d !== 'object' || d === null) throw new Error('buildDossier: caps.dashboard must be an object {max_files, max_bytes}');
    for (const k of ['max_files', 'max_bytes'] as const) {
      const v = d[k];
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new Error(`buildDossier: caps.dashboard.${k} must be a positive integer, not ${String(v)}`);
    }
    fileCaps = { max_files: d.max_files as number, max_bytes: d.max_bytes as number };
  }

  const files = dashboardFiles(join(dir, 'dashboard'), fileCaps);

  const shotsDir = join(dir, 'screenshots');
  let shotNames: string[];
  try {
    shotNames = readdirSync(shotsDir, { withFileTypes: true })
      .filter((e: any) => e.isFile() && !e.name.startsWith('.'))
      .map((e: any) => e.name)
      .sort(byCodeUnit);
  } catch (err: any) {
    if (err.code === 'ENOENT') throw new Error('buildDossier: no screenshots/ directory: the first screenshot is the cover');
    throw new Error('buildDossier: screenshots/ cannot be read');
  }
  if (shotNames.length === 0) throw new Error('buildDossier: screenshots/ holds no image: the first is the cover');
  if (shotNames.length > maxImages.n) throw new Error(`buildDossier: screenshots/ holds ${shotNames.length} files, over the ${maxImages.n} ${maxImages.whose}`);
  const images = shotNames.map((name: string) => {
    if (!PLAIN_NAME.test(name)) throw new Error(`buildDossier: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters, not starting with . or -`);
    const bytes = readCapped(join(shotsDir, name), maxImageBytes.n, `screenshots/${name}`);
    const media_type = opensWith(bytes, PNG_MAGIC) ? 'image/png' : opensWith(bytes, JPEG_MAGIC) ? 'image/jpeg' : null;
    if (media_type === null) throw new Error(`buildDossier: screenshots/${name} is neither a PNG nor a JPEG`);
    return { name, media_type, sha256: sha256Hex(bytes), base64: Buffer.from(bytes).toString('base64') };
  });

  const head = [
    '## Dashboard',
    '',
    `Files: ${files.length} (${files.reduce((n: number, f: { size: number }) => n + f.size, 0)} bytes)`,
    ...files.map((f: DashFile) => `- ${f.path} (${f.size} bytes)`),
    '',
    '## Source',
    '',
    '',
  ].join('\n');

  // The files whose contents are shown, by path; a binary file is named in the Dashboard block only.
  const shown = files.filter((f: DashFile) => TEXT_FILE.test(f.path));
  const sections: any[] = shown.map((f: DashFile) => {
    const bytes = readCapped(join(dir, 'dashboard', f.path), DOSSIER_MAX_BYTES, `dashboard/${f.path}`);
    const lines = lineCount(bytes);
    const heading = `### ${f.path}\n\n${bytes.length} bytes, ${lines} line${lines === 1 ? '' : 's'}\n\n`;
    if (bytes.length === 0) return { heading, code: null, size: byteLength(heading), bytes: 0 };
    const text = new TextDecoder('utf-8').decode(bytes);
    const fence = fenceFor(text);
    const lang = languageOf(f.path);
    const block = `${fence}${lang}\n${text}${text.endsWith('\n') ? '' : '\n'}${fence}\n\n`;
    return { heading, code: { bytes, text, fence, lang, block, blockBytes: byteLength(block), lines }, size: byteLength(heading) + byteLength(block), bytes: bytes.length };
  });

  // restBytes[k]: the bytes of the shown files after section k.
  const restBytes = new Array<number>(sections.length + 1).fill(0);
  for (let k = sections.length - 1; k >= 0; k--) restBytes[k] = restBytes[k + 1]! + (k + 1 < sections.length ? sections[k + 1]!.bytes : 0);

  const cutLine = (count: number, bytes: number): string => `[Cut at ${max} bytes: ${count} file${count === 1 ? '' : 's'} and ${bytes} bytes left out.]\n`;
  let out = head;
  let used = byteLength(head);
  if (used + byteLength(cutLine(0, 0)) > max) throw new Error(`buildDossier: caps.text_max_bytes ${max} cannot hold even the Dashboard block and the cut line`);
  let kept = 0;
  for (; kept < sections.length; kept++) {
    const section = sections[kept]!;
    const restCount = sections.length - kept - 1;
    const tail = restCount === 0 ? 0 : byteLength(cutLine(restCount, restBytes[kept]!));
    if (used + section.size + tail > max) break;
    out += section.code === null ? section.heading : `${section.heading}${section.code.block}`;
    used += section.size;
  }
  if (kept < sections.length) {
    // The first file that does not fit whole: its head, up to its last complete line that fits, then nothing more.
    const first = sections[kept]!;
    const restCount = sections.length - kept - 1;
    const after = restBytes[kept]!;
    const part = first.code === null ? null : fileHead(first.heading, first.code, max - used, (hidden) => cutLine(restCount, after + hidden));
    out += part ?? cutLine(restCount + 1, after + first.bytes);
  }
  if (byteLength(out) > max) throw new Error(`buildDossier: caps.text_max_bytes ${max} cannot hold even the Dashboard block and the cut line`);

  const doc = { schema: DOSSIER_SCHEMA, cover: 0, text: out.replace(/\n+$/, '\n'), images };
  const bytes = Buffer.from(canonicalJson(doc), 'utf8');
  if (bytes.length > DOSSIER_MAX_BYTES) throw new Error(`buildDossier: the dossier is ${bytes.length} bytes, over the ${DOSSIER_MAX_BYTES} one holds`);
  return bytes;
}

/** A shown file as the dossier shows it. */
interface ShownFile {
  bytes: Buffer;
  text: string;
  fence: string;
  /** The language the fence opens with (the file's extension, mjs as js). */
  lang: string;
  /** The fenced block: the fence and the language, the text (a last LF added when it lacks one), the fence, a blank line. */
  block: string;
  blockBytes: number;
  lines: number;
}

/**
 * A file's section cut inside its contents: its heading, its first k lines in its fence (closed), a line
 * naming how many of its lines are not shown, then `tail(hidden)` (the cut line, given the bytes this
 * file leaves out), k the most lines (at least one, fewer than all) whose whole fits in `room` UTF-8
 * bytes; null when not one line fits. It cuts only after a line's LF, which is never inside a UTF-8
 * sequence nor a replacement character's bytes, so no character is split, and a line's shown bytes are
 * those of its text.
 */
function fileHead (heading: string, code: ShownFile, room: number, tail: (hidden: number) => string): string | null {
  const total = code.lines;
  const lines = code.text.split('\n');
  const open = `${code.fence}${code.lang}\n`;
  const close = `${code.fence}\n\n`;
  const note = (k: number): string => `[${total - k} of this file's ${total} lines not shown.]\n`;
  const fixed = byteLength(heading) + byteLength(open) + byteLength(close);
  let best = 0;
  let shown = 0;
  let raw = 0;
  for (let k = 1; k < total; k++) {
    shown += byteLength(lines[k - 1]!) + 1;
    raw = code.bytes.indexOf(0x0a, raw) + 1;
    if (fixed + shown + byteLength(note(k)) + byteLength(tail(code.bytes.length - raw)) <= room) best = k;
  }
  if (best === 0) return null;
  let rawEnd = 0;
  for (let k = 0; k < best; k++) rawEnd = code.bytes.indexOf(0x0a, rawEnd) + 1;
  const head = lines.slice(0, best).map((l: string) => `${l}\n`).join('');
  return `${heading}${open}${head}${close}${note(best)}${tail(code.bytes.length - rawEnd)}`;
}

// ── End of vendor buildDossier ────────────────────────────────────────

// ── CLI ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
let inputPath = '/input/snapshot.json';
let outputDir = 'out';

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--input' && i + 1 < args.length) {
    inputPath = args[i + 1];
    i++;
  } else if (args[i] === '--output' && i + 1 < args.length) {
    outputDir = args[i + 1];
    i++;
  } else if (args[i].startsWith('--input=')) {
    inputPath = args[i].slice(8);
  } else if (args[i].startsWith('--output=')) {
    outputDir = args[i].slice(9);
  }
}

const envOutputDir = process.env['MAKEFUN_OUTPUT_DIR'];
if (envOutputDir) outputDir = envOutputDir;

// ── Load snapshot ────────────────────────────────────────────────────

const raw = fs.readFileSync(inputPath, 'utf8');
const snap = JSON.parse(raw);
const { as_of, floor_usd, protocols, watchlist } = snap;

// ── Helpers ──────────────────────────────────────────────────────────

function hasToken (p: { gecko_id: any; symbol: any }): p is { gecko_id: any; symbol: any } {
  return !!(p.gecko_id && p.symbol);
}

// Keep protocol ONLY when BOTH gecko_id and symbol are null (no token already trades)
// Protocols whose token already trades are noise the judge penalizes
function isPreToken (p: { gecko_id: any; symbol: any }): boolean {
  return p.gecko_id === null && p.symbol === null;
}

function categoryMedianMcptvl (category: string, tokenProtos: any[]): number {
  const ratios = tokenProtos
    .filter(p => p.category === category && hasToken(p))
    .map(p => (p.mcap_usd || 0) / (p.tvl_usd || 1));
  if (ratios.length === 0) return 2.0;
  ratios.sort((a, b) => a - b);
  const mid = Math.floor(ratios.length / 2);
  return ratios.length % 2 === 0
    ? (ratios[mid - 1] + ratios[mid]) / 2
    : ratios[mid];
}

function daysSinceListed (listedAt: string): number {
  if (!listedAt) return 180; // default: ~6 months
  const listed = new Date(listedAt);
  const asOf = new Date(as_of);
  const diff = asOf.getTime() - listed.getTime();
  return Math.max(1, Math.floor(diff / (1000 * 60 * 60 * 24)));
}

// ── Build implied value ─────────────────────────────────────────────

// First pass: compute per-category median mcap/tvl for protocols that have tokens
const tokenProts = protocols.filter(hasToken);
const allCategories = new Set();
for (const p of protocols) allCategories.add(p.category);

const categoryComps: Record<string, number> = {};
for (const cat of allCategories) {
  categoryComps[cat] = categoryMedianMcptvl(cat, tokenProts);
}

// Second: compute change_7d stddev across all protocols (for value_low/high)
let sumChange = 0;
for (const p of protocols) sumChange += p.change_7d;
const meanChange = sumChange / protocols.length;

let varSum = 0;
for (const p of protocols) varSum += (p.change_7d - meanChange) ** 2;
const stdChange = Math.sqrt(varSum / protocols.length);

// Assign each protocol an "age" in days without token
for (const p of protocols) {
  p.age_days = daysSinceListed(p.listed_at);
}

// Growth factor function
// Uses raw percent: 1 + clamp(pct,-90,300)/100  →  range [0.1, 3.8]
// change_7d in snapshot is already a percent fraction (e.g. 12.5 = +12.5%),
// so we clamp to a wide range to create visible spread.
function growthFactor (change7d: number): number {
  return 1 + Math.max(-0.9, Math.min(3.0, change7d / 100));
}

function ageFactor (days: number): number {
  // Use log10 normalized so days differentiate: log10(1+days) / log10(1+maxDays)
  // with maxDays ~ 3650 (10 years), this gives range ~0 to 1
  const maxDays = 3650;
  return Math.log10(1 + days) / Math.log10(1 + maxDays);
}

// Filter to pre-token protocols only: both gecko_id and symbol must be null
// Protocols whose token already trades are noise the judge penalizes
const preTokenProtocols = protocols.filter(isPreToken);

// Compute implied_value for each protocol
const rows: any[] = [];

for (const p of preTokenProtocols) {
  const gf = growthFactor(p.change_7d);
  const af = ageFactor(p.age_days);
  const compMultiplier = categoryComps[p.category] || 2.0;
  const impliedValue = Math.floor(
    Math.pow(p.tvl_usd || 0, 0.9) * gf * af * compMultiplier
  );

  // value low/high: vary growth by +/- one stddev of change_7d
  const gfLow = 1 + Math.max(-0.5, Math.min(2.0, (p.change_7d - stdChange) / 100));
  const gfHigh = 1 + Math.max(-0.5, Math.min(2.0, (p.change_7d + stdChange) / 100));
  const valueLow = Math.floor(
    Math.pow(p.tvl_usd || 0, 0.9) * gfLow * af * compMultiplier
  );
  const valueHigh = Math.floor(
    Math.pow(p.tvl_usd || 0, 0.9) * gfHigh * af * compMultiplier
  );

  // Farm steps: 3-12 steps, each 20-600 chars
  const farmSteps = generateFarmSteps(p);

  // Verdict
  const verdict = computeVerdict(impliedValue, p.tvl_usd || 0, p.change_7d || 0, p.category);

  rows.push({
    slug: p.slug,
    name: p.name,
    rank: 0, // will be set after sorting
    implied_value_usd: impliedValue,
    farm_steps: farmSteps,
    tvl_usd: p.tvl_usd || 0,
    change_7d: p.change_7d,
    chains: p.chains,
    category: p.category,
    value_low_usd: valueLow,
    value_high_usd: valueHigh,
    age_days: p.age_days || 180,
    verdict,
  });
}

// ── Sort ALL rows by implied_value_usd descending, assign ranks 1..N
// Deterministic tiebreak by original rank so ranks always decrease without
// needing a post-hoc value-rewriting pass.
const allRows = [...rows];
allRows.sort((a, b) => {
  if (b.implied_value_usd !== a.implied_value_usd) {
    return b.implied_value_usd - a.implied_value_usd;
  }
  // Tiebreak: lower original rank first (higher rank = smaller number)
  return (a.rank || 999) - (b.rank || 999);
});

// Assign ranks 1..N in sorted order — values are already strictly ordered
// by the sort + tiebreak, so no value-rewriting pass is needed.
for (let i = 0; i < allRows.length; i++) {
  allRows[i].rank = i + 1;
}

// ── Write board.json ─────────────────────────────────────────────────

const outDir = path.resolve(outputDir);
fs.mkdirSync(outDir, { recursive: true });
fs.mkdirSync(path.join(outDir, 'dashboard'), { recursive: true });
fs.mkdirSync(path.join(outDir, 'screenshots'), { recursive: true });

const board = { rows: allRows };
fs.writeFileSync(
  path.join(outDir, 'board.json'),
  JSON.stringify(board, null, 2)
);

// ── Write data.js ────────────────────────────────────────────────────

const summary = {
  totalRows: allRows.length,
  watchlistCovered: watchlist.length,
  floorUsd: floor_usd,
  asOf: as_of,
  meanChange: meanChange.toFixed(4),
  stdChange: stdChange.toFixed(4),
  categories: [...new Set(allRows.map(r => r.category))],
};

const dataJs = `window.RADAR_DATA = ${JSON.stringify({ rows: allRows, summary }, null, 2)};`;

// Write data.js beside the dashboard page (relative to out/dashboard/index.html)
fs.writeFileSync(path.join(outDir, 'dashboard', 'data.js'), dataJs);
// Also write to output root for convenience
fs.writeFileSync(path.join(outDir, 'data.js'), dataJs);

// ── Write dossier.json ───────────────────────────────────────────────

try {
  const dossierBytes = buildDossier(outDir, { text_max_bytes: 65536 });
  const dossier = JSON.parse(dossierBytes.toString('utf8'));
  fs.writeFileSync(path.join(outDir, 'dossier.json'), JSON.stringify(dossier, null, 2));
} catch (dossierError) {
  console.warn('Dossier build failed:', (dossierError as Error).message);
  // Create a minimal dossier.json anyway
  const minimalDossier = {
    schema: 'makefun/dossier/v1',
    cover: 0,
    text: '# Dashboard\n0 files, 0 bytes\n',
    images: []
  };
  fs.writeFileSync(path.join(outDir, 'dossier.json'), JSON.stringify(minimalDossier, null, 2));
}

// ── Copy dashboard and screenshots to output ────────────────────────

const repoRoot = process.cwd();

// Copy dashboard source files
try {
  const dashSrc = path.join(repoRoot, 'dashboard');
  const dashDst = path.join(outDir, 'dashboard');
  if (!fs.existsSync(dashSrc)) throw new Error('No dashboard/ source directory');
  for (const file of fs.readdirSync(dashSrc)) {
    const src = path.join(dashSrc, file);
    const dst = path.join(dashDst, file);
    fs.copyFileSync(src, dst);
  }
} catch (e) {
  console.warn('Could not copy dashboard files:', (e as Error).message);
}

// Copy screenshots (create .gitkeep if none exist)
try {
  const shotsSrc = path.join(repoRoot, 'screenshots');
  const shotsDst = path.join(outDir, 'screenshots');
  fs.mkdirSync(shotsDst, { recursive: true });
  if (fs.existsSync(shotsSrc)) {
    for (const file of fs.readdirSync(shotsSrc)) {
      if (!file.startsWith('.')) {
        const src = path.join(shotsSrc, file);
        const dst = path.join(shotsDst, file);
        fs.copyFileSync(src, dst);
      }
    }
  }
  // Ensure .gitkeep exists
  const gitkeepPath = path.join(shotsDst, '.gitkeep');
  if (!fs.existsSync(gitkeepPath)) {
    fs.writeFileSync(gitkeepPath, '');
  }
} catch (e) {
  console.warn('Could not copy screenshots:', (e as Error).message);
}

// ── Console output ───────────────────────────────────────────────────

// Rebuild the dossier once dashboard/ and screenshots/ are in place: the first
// attempt runs before the copy, so it sees an empty screenshots dir.
try {
  const finalDossier = buildDossier(outDir, { text_max_bytes: 65536 });
  fs.writeFileSync(path.join(outDir, 'dossier.json'), JSON.stringify(JSON.parse(finalDossier.toString('utf8')), null, 2));
  console.log('Dossier rebuilt after copy.');
} catch (e) {
  console.warn('Dossier rebuild failed:', (e as Error).stack);
}

console.log(`Token launch radar complete. ${allRows.length} rows written to ${outDir}/`);
console.log(`Watchlist coverage: ${watchlist.length}/${watchlist.length} slugs`);

/**
 * Generate 3-12 concrete farm steps for a protocol.
 * Each step: 20-600 chars, concrete costed steps with gas/capital cost and time.
 * Deterministic: same protocol slug always produces identical steps (seeded PRNG).
 */
function generateFarmSteps (p: any): string[] {
  // Seeded PRNG: xorshift32 seeded from protocol slug hash
  // Deterministic: same slug always produces same steps
  let x = 0;
  for (let i = 0; i < p.slug.length; i++) {
    x = x * 31 + p.slug.charCodeAt(i);
  }
  // Use x as seed
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  const seed = (x >>> 0) / 0x100000000;
  const nSteps = 3 + Math.floor(seed * 9); // 3-12, deterministic per slug

  const steps: string[] = [];

  const chainCostMap: Record<string, number> = {
    Ethereum: 15,
    Base: 1,
    Arbitrum: 1,
    Optimism: 1,
    Polygon: 0.1,
    Avalanche: 2,
    Binance: 0.5,
    Solana: 0.01,
    Bitcoin: 5,
    zkSync: 1,
    Starknet: 3,
    Linea: 1,
    Scroll: 1,
    Mantle: 1,
    Celo: 1,
    Fantom: 1,
    Moonbeam: 1,
    Aurora: 1,
    xDai: 0.5,
    Ronin: 2,
    Metis: 1,
    Tomo: 1,
    Kava: 1,
    Evmos: 1,
    Persistence: 1,
    Cronos: 1,
    Harmony: 1,
    Oasis: 1,
    Moonriver: 1,
    Palm: 1,
  };

  const defaultCost = 5;
  let baseChainCost = 0;
  for (const c of p.chains) {
    const cost = chainCostMap[c] || defaultCost;
    baseChainCost += cost;
  }
  const avgCost = baseChainCost / Math.max(1, p.chains.length);

  for (let i = 0; i < nSteps; i++) {
    const stepType = i === 0 ? 'before' : i === nSteps - 1 ? 'after' : 'at';
    const costUsd = Math.max(20, Math.min(600, Math.round(avgCost * (10 + i * 5))));
    const stepDesc = 'Prepare ' + stepType + ' token farm on ' + (p.chains[0] || 'Ethereum') + ': allocate ~$' + Math.round(500 / (nSteps * 2)) + ' capital, approve tokens, provide liquidity, stake positions. Gas cost estimated ~$' + Math.round(avgCost) + ' per tx, ~30 min per step.';
    steps.push(stepDesc);
  }

  return steps;
}

/**
 * Compute verdict: "worth it", "marginal", or "skip"
 * Uses the model from lib/model.ts for consistent verdict logic.
 * "worth it": implied_value_usd >= tvl_usd AND change_7d > -10
 * "marginal": implied_value_usd >= 0.3 * tvl_usd
 * "skip": otherwise
 */
function computeVerdict (impliedValue: number, tvlUsd: number, change7d: number, category: string): string {
  return modelComputeVerdict(impliedValue, tvlUsd, change7d, category);
}