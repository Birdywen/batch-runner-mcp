// Tool implementations for the forge MCP bridge: async omega_batch runner,
// read/grep/edit/undo/write/sqlite/health. server.mjs only does protocol and
// process spawning.

import { writeFileSync, mkdirSync, readFileSync, existsSync, statSync, copyFileSync, rmSync, renameSync, chmodSync, linkSync, readdirSync } from 'node:fs';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import path from 'node:path';
import { guardSteps } from './batch-guard.mjs';

// ---------- tool PATH (self-healing, runs before anything probes a binary) ----------
// Hosts may launch this server with a minimal PATH that lacks the Homebrew
// prefix, so `rg` would probe as absent. Fix it at module load so every binary
// probe in this file (rg, python3) sees the same PATH the batch shells get.
const TOOL_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];
const pathSep = process.platform === 'win32' ? ';' : ':';
{
  const cur = (process.env.PATH || '').split(pathSep).filter(Boolean);
  const extra = TOOL_DIRS.filter((d) => !cur.includes(d));
  if (extra.length) process.env.PATH = [...extra, ...cur].join(pathSep);
}
// A caller-supplied PATH still wins: withToolPath() in server.mjs prepends the
// same dirs to the child env, and explicit `environment.PATH` overrides this.
export function toolPathExtras() { return TOOL_DIRS; }

// ---------- write snapshots (pre-write backup + rollback) ----------
// File-level undo net for omega_edit.
const SNAP_DIR = process.env.OMEGA_SNAP_DIR || '/tmp/omega-snaps';
const snapStats = new Map(); // batchId -> [{ path, snap, existed }]

function snapshotFile(abs, batchId) {
  mkdirSync(SNAP_DIR, { recursive: true });
  const sha = createHash('sha256').update(readFileSync(abs)).digest('hex').slice(0, 16);
  const snap = path.join(SNAP_DIR, `${sha}.snap`);
  if (!existsSync(snap)) copyFileSync(abs, snap);
  const list = snapStats.get(batchId) || [];
  list.push({ path: abs, snap, existed: true });
  snapStats.set(batchId, list);
  return snap;
}

function snapshotMissing(abs, batchId) {
  mkdirSync(SNAP_DIR, { recursive: true });
  const sha = createHash('sha256').update(abs).digest('hex').slice(0, 16);
  const snap = path.join(SNAP_DIR, `absent-${sha}.snap`);
  if (!existsSync(snap)) writeFileSync(snap, '');
  const list = snapStats.get(batchId) || [];
  list.push({ path: abs, snap, existed: false });
  snapStats.set(batchId, list);
}

// Restoring a file that never existed means deleting what we created, not
// writing an empty file over it -- otherwise "undo" leaves litter behind.
function describe(entry) {
  return entry.existed ? `restored ${entry.path}` : `removed ${entry.path} (did not exist before)`;
}

function restoreOne(entry) {
  if (entry.existed) {
    mkdirSync(path.dirname(entry.path), { recursive: true });
    copyFileSync(entry.snap, entry.path);
    return `restored ${entry.path}`;
  }
  rmSync(entry.path, { force: true });
  return `removed ${entry.path} (did not exist before)`;
}

function persistSnapManifest(batchId, list) {
  mkdirSync(SNAP_DIR, { recursive: true });
  writeFileSync(path.join(SNAP_DIR, `${batchId}.json`), JSON.stringify(list, null, 1));
}

export function omegaUndo(args) {
  const batchId = args.batchId;
  if (!batchId) return { isError: true, text: 'batchId is required' };
  let list = snapStats.get(batchId);
  const f = path.join(SNAP_DIR, `${batchId}.json`);
  if (!list && existsSync(f)) list = JSON.parse(readFileSync(f, 'utf8'));
  if (!list || !list.length) return { isError: true, text: `no snapshot for batch: ${batchId}` };
  const dry = args.dryRun === true;
  if (args.paths) {
    const want = new Set((Array.isArray(args.paths) ? args.paths : [args.paths]).map((p) => path.resolve(p)));
    list = list.filter((e) => want.has(e.path));
    if (!list.length) return { isError: true, text: 'no snapshot entries match the given paths' };
  }
  const lines = list.map((e) => {
    if (dry) return `[dry] ${describe(e)}`;
    return restoreOne(e);
  });
  return {
    isError: false,
    text: `undo ${batchId}: ${list.length} file(s) ${dry ? 'WOULD BE RESTORED (DRY-RUN)' : 'restored'}\n${lines.join('\n')}`,
  };
}

// ---------- vfs_local_write ----------
// Exists so content with quotes, $, newlines or CJK never has to survive a shell
// quoting layer: write the file, then run it.
export function vfsLocalWrite(args) {
  if (!args.path) return { isError: true, text: 'path is required' };
  const sources = ['content', 'content_b64', 'content_file'].filter((key) => args[key] !== undefined);
  if (sources.length !== 1) {
    return { isError: true, text: `exactly one of content / content_b64 / content_file is required (received ${sources.length})` };
  }
  const abs = path.resolve(args.path);
  let body;
  try {
    if (sources[0] === 'content_b64') {
      const encoded = String(args.content_b64).replace(/\s/g, '');
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
        return { isError: true, text: 'content_b64 is not valid canonical base64' };
      }
      body = Buffer.from(encoded, 'base64');
    } else if (sources[0] === 'content_file') {
      body = readFileSync(path.resolve(args.content_file));
    } else {
      body = Buffer.from(String(args.content), 'utf8');
    }
  } catch (err) {
    return { isError: true, text: `content read failed: ${err.message}` };
  }

  const existed = existsSync(abs);
  if (args.requireMissing && existed) {
    return { isError: true, text: `refused: target already exists: ${abs}` };
  }
  let initial = null;
  if (existed) {
    try {
      const st = statSync(abs);
      if (!st.isFile()) return { isError: true, text: `target is not a file: ${abs}` };
      initial = {
        hash: createHash('sha256').update(readFileSync(abs)).digest('hex'),
        dev: st.dev,
        ino: st.ino,
        mode: st.mode & 0o777,
      };
    } catch (err) {
      return { isError: true, text: `target inspection failed: ${err.message}` };
    }
  }
  if (args.expectedSha256 !== undefined) {
    const expected = String(args.expectedSha256).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) return { isError: true, text: 'expectedSha256 must be a 64-character hexadecimal digest' };
    if (!initial || initial.hash !== expected) {
      return { isError: true, text: `expectedSha256 mismatch: expected ${expected}, found ${initial ? initial.hash : '(missing file)'}` };
    }
  }

  mkdirSync(path.dirname(abs), { recursive: true });
  if (args.append) {
    // Retain append(2) semantics rather than pretending a read-concatenate-rename
    // cycle is safe in the presence of other appenders.
    try {
      writeFileSync(abs, body, { flag: args.requireMissing ? 'ax' : 'a' });
      return { isError: false, text: `appended: ${abs} (${body.length} bytes)` };
    } catch (err) {
      return { isError: true, text: `append failed: ${err.message}` };
    }
  }

  const temp = path.join(path.dirname(abs), `.${path.basename(abs)}.omega-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, body, initial ? { mode: initial.mode } : undefined);
    if (initial) chmodSync(temp, initial.mode);
    if (args.requireMissing && existsSync(abs)) throw new Error('target appeared while content was staged');
    if (initial && args.expectedSha256 !== undefined) {
      const st = statSync(abs);
      const hash = createHash('sha256').update(readFileSync(abs)).digest('hex');
      if (st.dev !== initial.dev || st.ino !== initial.ino || hash !== initial.hash) {
        throw new Error('target changed while content was staged');
      }
    }
    if (args.requireMissing) {
      // link(2) fails atomically with EEXIST, unlike rename which replaces.
      linkSync(temp, abs);
      rmSync(temp, { force: true });
    } else {
      renameSync(temp, abs);
    }
    const writtenHash = createHash('sha256').update(body).digest('hex');
    return { isError: false, text: `written atomically: ${abs} (${body.length} bytes, sha256 ${writtenHash})` };
  } catch (err) {
    try { rmSync(temp, { force: true }); } catch {}
    return { isError: true, text: `write failed, target not replaced: ${err.message}` };
  }
}

// ---------- omega_batch (async) ----------
// MCP tools/call is request/response, but a batch can run for minutes, so the
// call returns a job id immediately and progress is polled separately.
// Job state is written to JOB_DIR after every step, so a server restart leaves
// a readable record (reported as "interrupted") instead of "no such batch".
const jobs = new Map();
const activeKills = new Map(); // jobId -> kill() for the running step
const JOB_DIR = process.env.OMEGA_JOB_DIR || '/tmp/omega-jobs';
const STEP_INLINE = 4000;
// show:"all" keeps output up to this size whole in the verdict (it used to get the same 4000-char head+tail
// cut as everything else, so "all" silently was not all)
const SHOW_ALL_MAX = 16000;
// Line clipping keeps context small; measured on 4231 real show:"all" steps, 300 -> 1000 costs 5.7% more
// text and leaves 145 steps clipped instead of 631. Every clip is marked, and the header says where the rest is.
const SHOW_LINE_MAX = 300;
const SHOW_ALL_LINE_MAX = 1000;
// The wait cap protects hosts with a short MCP tool timeout (~60s). Hosts with a
// long one (Claude Code's is hours) can raise both via env so one call covers a
// long job instead of many polls.
const BATCH_WAIT_MAX = Math.max(1000, Number(process.env.OMEGA_MAX_WAIT_MS) || 50000);
const BATCH_WAIT_DEFAULT = Math.min(BATCH_WAIT_MAX, Number(process.env.OMEGA_DEFAULT_WAIT_MS) || 45000);
const FAIL_TAIL_LINES = 12;
const HEARTBEAT_MS = 2000;
// After partialMs the early answer is only given inside this window: later the host has already
// moved the call to the background, and ending it then would only add a round trip.
const PARTIAL_WINDOW_MS = 8000;
const PROGRESS_EVERY_MS = 10000;
const UNTIL_EVERY_MS = 10000;
const UNTIL_TIMEOUT_MS = 600000;
const UNTIL_TIMEOUT_MAX = 6 * 3600000;

// "30s" / "5m" / "1h" / ms; a bare number under 1000 means seconds.
export function parseDuration(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'number') return v < 1000 && v > 0 ? v * 1000 : v;
  const m = String(v).match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  const mult = { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2] || 'ms'];
  return Math.round(n * mult);
}

// step.until: rerun the step's own command_line until it passes (exit 0 + expect). Replaces the
// hand-written `for i in ...; do sleep; check; case $rc` loops, which hid their polls until the end.
const UNTIL_KEYS = ['every', 'timeout', 'failExit', 'failRegex'];
function untilProblem(step) {
  const u = step.until;
  if (u === undefined) return null;
  if (!u || typeof u !== 'object' || Array.isArray(u)) return 'until must be an object like {"every":"30s","timeout":"10m"}';
  const extra = Object.keys(u).filter((k) => !UNTIL_KEYS.includes(k));
  if (extra.length) return `until has unknown key(s) ${extra.join(', ')}; allowed: ${UNTIL_KEYS.join(', ')} (the check itself is the step's command_line + expect)`;
  if (step.retries) return 'until and retries cannot be combined';
  const every = u.every === undefined ? UNTIL_EVERY_MS : parseDuration(u.every);
  const timeout = u.timeout === undefined ? UNTIL_TIMEOUT_MS : parseDuration(u.timeout);
  if (!(every >= 200)) return `until.every must be a duration of at least 200ms (got ${JSON.stringify(u.every)})`;
  if (!(timeout > 0 && timeout <= UNTIL_TIMEOUT_MAX)) return `until.timeout must be a duration up to 6h (got ${JSON.stringify(u.timeout)})`;
  if (every >= timeout) return `until.every (${every / 1000}s) must be shorter than until.timeout (${timeout / 1000}s); a bare number under 1000 means seconds`;
  const codes = u.failExit === undefined ? [] : [].concat(u.failExit);
  if (!codes.every((c) => Number.isInteger(c) && c !== 0)) return 'until.failExit must be non-zero exit code(s)';
  if (u.failRegex !== undefined) {
    try { makeRe(u.failRegex, 'm'); } catch (err) { return `until.failRegex invalid: ${err.message}`; }
  }
  return null;
}
function untilConfig(step) {
  if (!step.until) return null;
  const u = step.until;
  return {
    every: parseDuration(u.every) ?? UNTIL_EVERY_MS,
    timeout: parseDuration(u.timeout) ?? UNTIL_TIMEOUT_MS,
    failExit: u.failExit === undefined ? [] : [].concat(u.failExit),
    failRegex: u.failRegex ? makeRe(u.failRegex, 'm') : null,
  };
}
// Why polling must stop now, or null to keep going.
function untilStop(u, r, full) {
  if (u.failExit.includes(r.exitCode)) return `stop condition: exit=${r.exitCode}`;
  const hit = u.failRegex && String(full).match(u.failRegex);
  if (hit) return `stop condition: failRegex matched "${hit[0].slice(0, 80)}"`;
  // A command that cannot start will not start on the next poll either.
  if (r.exitCode === 126 || r.exitCode === 127) return `the check itself cannot run (exit=${r.exitCode})`;
  if (r.exitCode === null && !r.signal && !r.timedOut) return 'the check itself cannot run';
  return null;
}
// A clipped line always says how much is missing: 709 of 6915 results had lines quietly cut at 300 chars.
export const clipLine = (l, max) => (l.length > max ? `${l.slice(0, max)}... [+${l.length - max} chars]` : l);
// JS has no (?i)/(?s)/(?m) prefix, but rg and Python do and callers write it: turn it into flags.
export function makeRe(src, flags = '') {
  const m = String(src).match(/^\(\?([ims]+)\)/);
  return m ? new RegExp(String(src).slice(m[0].length), [...new Set(flags + m[1])].join('')) : new RegExp(src, flags);
}
const lastLine = (text) => (String(text || '').trimEnd().split('\n').pop() || '').slice(0, 160);

// One line for progress notifications: what is done, what is running.
function progressLine(job) {
  const c = job.current;
  const last = job.results[job.results.length - 1];
  const bits = [`${job.done}/${job.total} done`];
  if (last) bits.push(`${last.ok ? 'ok' : 'FAIL'}: ${last.label}`);
  if (c) {
    const secs = Math.round((Date.now() - Date.parse(c.startedAt)) / 1000);
    bits.push(`running ${c.i}. ${c.label} ${secs}s${c.poll ? ` (poll ${c.poll}${c.last ? `: ${c.last}` : ''})` : ''}`);
  }
  return bits.join(' | ').slice(0, 400);
}

// Failure view: the end of the output is where errors are, so show the tail.
function failTail(text) {
  const body = String(text || '')
    .replace(/^\[truncated\][\s\S]*?\n\n/, '')
    .replace(/^exit=\S+ signal=\S+ timedOut=\S+ chars=\d+\n?/m, '')
    .trimEnd();
  if (!body) return [];
  const ls = body.split('\n');
  // Short output is shown whole; otherwise a clipped line says so.
  if (body.length <= 1500 && ls.length <= FAIL_TAIL_LINES) return ls;
  const clip = (l) => clipLine(l, 300);
  // The first real error is usually at the TOP of a compiler/vitest log, while
  // the tail is boilerplate. Lead with those lines so a 12-line tail window
  // cannot hide the one line that says what broke.
  const ERR = /(error|Error|ERROR|FAIL|Failed|Traceback|Exception|panic:)/;
  const hits = [];
  for (let i = 0; i < ls.length && hits.length < 5; i++) {
    if (ERR.test(ls[i]) && !hits.some((h) => h.i === i)) hits.push({ i, l: ls[i] });
  }
  const tail = ls.length > FAIL_TAIL_LINES ? ls.slice(-FAIL_TAIL_LINES) : ls;
  const tailStart = ls.length - tail.length;
  const lead = hits.filter((h) => h.i < tailStart);
  const out = [];
  if (lead.length) {
    out.push('first error(s):');
    for (const h of lead) out.push(`  ${h.i + 1}: ${clip(h.l)}`);
  }
  if (out.length) out.push('tail:');
  out.push(...tail.map(clip));
  return out;
}

// Success view for show:true steps: last 40 lines of output, long lines clipped.
function showTail(text, hasRef = false) {
  const body = String(text || '')
    .replace(/^\[truncated\][\s\S]*?\n\n/, '')
    .replace(/^exit=\S+ signal=\S+ timedOut=\S+ chars=\d+\n?/m, '')
    .trimEnd();
  if (!body) return [];
  const ls = body.split('\n');
  // Output up to STEP_INLINE chars has no artifact ref, so cutting it to the last
  // 40 lines lost its head for good (callers re-ran or dug through job files).
  // Show it whole; only longer output (which has a ref) is cut to the tail.
  const cut = ls.length > 40 && (hasRef || body.length > STEP_INLINE);
  return (cut ? ['...', ...ls.slice(-40)] : ls).map((l) => clipLine(l, SHOW_LINE_MAX));
}

// show:true = tail (where the result usually is), show:"head" = the summary /
// header, show:"all" = everything. Unknown values are a config error, not a
// silent no-op -- `show:"yes"` used to drop the output with no warning.
const SHOW_MODES = new Set(['tail', 'head', 'all']);
function showMode(step) {
  if (step.show === true) return 'tail';
  if (typeof step.show === 'string' && SHOW_MODES.has(step.show)) return step.show;
  if (step.show === false || step.show === undefined) return null;
  return 'invalid';
}
function showPart(text, mode, hasRef = false) {
  if (mode === true) mode = 'tail';
  if (mode === 'all') return String(text || '').trimEnd().split('\n').map((l) => clipLine(l, SHOW_ALL_LINE_MAX));
  if (mode === 'head') {
    const body = String(text || '').trimEnd();
    if (!body) return [];
    const ls = body.split('\n');
    return (ls.length > 40 && hasRef ? [...ls.slice(0, 40), '...'] : ls).map((l) => clipLine(l, SHOW_LINE_MAX));
  }
  return showTail(text, hasRef);
}

function persistJob(job) {
  try {
    mkdirSync(JOB_DIR, { recursive: true });
    // atomic: write a temp file then rename, so a reader (forge-wait) never sees half a file
    const dst = path.join(JOB_DIR, `${job.id}.json`), tmp = `${dst}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(job, null, 1)); renameSync(tmp, dst);
  } catch { /* best effort */ }
}

// A hint for an omega_edit miss, so the caller can fix the edit without re-reading the file:
// a whitespace-only difference (indentation, tabs), or the first line where the text diverges.
export function nearMiss(text, old) {
  const lines = text.split('\n');
  const want = old.split('\n');
  const lineAt = (idx) => text.slice(0, idx).split('\n').length;
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  const first = want.find((l) => l.trim()) ?? '';
  if (!first.trim()) return '';
  const k = want.indexOf(first);
  const lead = (s) => s.match(/^[ \t]*/)[0];
  const show = (s) => JSON.stringify(s.length > 120 ? `${s.slice(0, 117)}...` : s);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== first.trim()) continue;
    const start = i - k;
    if (start < 0) continue;
    const got = lines.slice(start, start + want.length);
    if (got.length === want.length && squash(got.join('\n')) === squash(old)) {
      const j = want.findIndex((w, n) => w !== got[n]);
      const ws = lead(want[j]) !== lead(got[j])
        ? `indent: you have ${JSON.stringify(lead(want[j]))}, file has ${JSON.stringify(lead(got[j]))}`
        : `file line is ${show(got[j])}`;
      return `; matches ignoring whitespace at line ${start + 1}, first difference at line ${start + 1 + j} (${ws})`;
    }
    let j = 0;
    while (j < want.length && got[j] === want[j]) j++;
    if (j >= 1 || lines[i].trim() === first.trim()) {
      const at = start + 1 + j;
      return `; first line found at line ${i + 1}, diverges at line ${at}: file has ${show(lines[at - 1] ?? '<end of file>')}, you have ${show(want[j] ?? '')}`;
    }
  }
  const flat = squash(text).indexOf(squash(first));
  return flat < 0 ? '; first line not found anywhere in the file' : '';
}

function loadJob(id) {
  const live = jobs.get(id);
  if (live) return live;
  const f = path.join(JOB_DIR, `${id}.json`);
  if (!existsSync(f)) return null;
  let job;
  try { job = JSON.parse(readFileSync(f, 'utf8')); }
  catch { return { id, state: 'running', results: [], done: 0, total: 0, started: new Date().toISOString(), note: 'job file unreadable this tick (being written); retrying' }; }
  // A "running" job on disk that this process does not own was cut off by a
  // restart: it will never finish, so say so instead of polling forever.
  const fresh = Date.now() - (job.heartbeat || 0) < HEARTBEAT_MS * 5;
  if (job.state === 'running' && !fresh) {
    job.state = 'interrupted';
    job.note = 'server restarted while this job was running; steps after the last recorded one did not complete';
  }
  return job;
}

function checkExpect(e, out, cwd) {
  const has = (s) => out.includes(s);
  const list = (v) => (Array.isArray(v) ? v : [v]);
  if (e.contains && !list(e.contains).every(has)) {
    return ['expectation', `expect.contains failed: ${list(e.contains).filter((s) => !has(s)).join(', ')}`];
  }
  if (e.notContains && list(e.notContains).some(has)) {
    return ['expectation', `expect.notContains hit: ${list(e.notContains).filter(has).join(', ')}`];
  }
  if (e.regex) {
    try {
      if (!makeRe(e.regex, 'm').test(out)) return ['expectation', `expect.regex failed: ${e.regex}`];
    } catch (err) {
      return ['configuration', `expect.regex invalid: ${err.message}`];
    }
  }
  // count: how many times a pattern occurs, optionally requiring an exact
  // number. `wc -l`-style output is the common case: a bare `contains: [" 42 "]`
  // cannot tell 42 lines from 420 lines.
  if (e.count) {
    // A bare string means "occurs at least once".
    const spec = typeof e.count === 'string' ? { regex: e.count, min: 1 } : e.count;
    const src = spec.regex || spec.contains;
    if (!src) return ['configuration', 'expect.count needs a regex or contains'];
    let n;
    try {
      n = spec.regex
        ? (out.match(makeRe(spec.regex, 'gm')) || []).length
        : out.split(spec.contains).length - 1;
    } catch (err) {
      return ['configuration', `expect.count regex invalid: ${err.message}`];
    }
    const want = spec.equals !== undefined ? spec.equals : spec.min;
    if (spec.equals !== undefined && n !== spec.equals) {
      return ['expectation', `expect.count failed: found ${n}, want exactly ${spec.equals}`];
    }
    if (spec.min !== undefined && n < spec.min) {
      return ['expectation', `expect.count failed: found ${n}, want >= ${spec.min}`];
    }
    if (spec.max !== undefined && n > spec.max) {
      return ['expectation', `expect.count failed: found ${n}, want <= ${spec.max}`];
    }
    if (want === undefined && spec.max === undefined) {
      return ['configuration', 'expect.count needs equals, min or max'];
    }
  }
  // maxLines: catches a command that floods the log where the old behaviour
  // only saw "exit 0" and called it a pass.
  if (e.maxLines !== undefined) {
    const n = out.length ? out.trimEnd().split('\n').length : 0;
    if (n > e.maxLines) return ['expectation', `expect.maxLines failed: ${n} lines, want <= ${e.maxLines}`];
  }
  // files: outputs the step must have produced (screenshots, builds). A path, or {path, minBytes}
  // (default 1 byte, so an empty file is a miss). Relative paths resolve against the step cwd.
  if (e.files) {
    const bad = [];
    for (const f of list(e.files)) {
      const p = typeof f === 'string' ? f : f && f.path;
      const min = typeof f === 'object' && Number.isInteger(f.minBytes) ? f.minBytes : 1;
      let size = -1;
      try { size = statSync(path.resolve(cwd || process.cwd(), p)).size; } catch { /* missing */ }
      if (size < 0) bad.push(`${p} (missing)`);
      else if (size < min) bad.push(`${p} (${size} bytes, want >= ${min})`);
    }
    if (bad.length) return ['expectation', `expect.files failed: ${bad.join(', ')}`];
  }
  return null;
}

// batch-level files: small helper scripts or inputs written into a per-job dir (env OMEGA_FILES in
// every step), removed when the job ends. Replaces heredoc + cp + rm chains.
function validateFiles(files) {
  if (files === undefined) return null;
  if (!Array.isArray(files) || files.length > 16) return 'refused: files must be an array of at most 16 {path, content}; nothing was run.';
  for (const f of files) {
    if (!f || typeof f.path !== 'string' || typeof f.content !== 'string') return 'refused: each file needs string path and content; nothing was run.';
    if (!f.path || path.isAbsolute(f.path) || f.path.split('/').includes('..')) return `refused: file path must be relative without ".." (got ${JSON.stringify(f.path)}); nothing was run.`;
    if (f.content.length > 1_000_000) return `refused: file ${f.path} is over 1 MB; nothing was run.`;
  }
  return null;
}

// Reject bad step config BEFORE any step runs, so a typo in step 5 cannot leave
// steps 1-4 already executed with side effects.
function validateSteps(steps) {
  const problems = [];
  steps.forEach((st, i) => {
    const at = `step ${i + 1}${st && st.label ? ` (${st.label})` : ''}`;
    if (!st || typeof st !== 'object') { problems.push(`${at}: must be an object`); return; }
    if (typeof st.command_line !== 'string' || !st.command_line.trim()) problems.push(`${at}: command_line is required`);
    if (showMode(st) === 'invalid') problems.push(`${at}: show must be true, false, "tail", "head" or "all" (got ${JSON.stringify(st.show)})`);
    const up = untilProblem(st);
    if (up) problems.push(`${at}: ${up}`);
    const e = st.expect;
    if (!e) return;
    const rx = (label, src) => { try { makeRe(src, 'm'); } catch (err) { problems.push(`${at}: ${label} invalid: ${err.message}`); } };
    if (e.regex) rx('expect.regex', e.regex);
    if (e.count) {
      const spec = typeof e.count === 'string' ? { regex: e.count, min: 1 } : e.count;
      if (!spec || typeof spec !== 'object' || !(spec.regex || spec.contains)) problems.push(`${at}: expect.count needs a regex or contains`);
      else {
        if (spec.regex) rx('expect.count regex', spec.regex);
        if (spec.equals === undefined && spec.min === undefined && spec.max === undefined) problems.push(`${at}: expect.count needs equals, min or max`);
        for (const k of ['equals', 'min', 'max']) if (spec[k] !== undefined && !Number.isInteger(spec[k])) problems.push(`${at}: expect.count.${k} must be an integer`);
      }
    }
  });
  return problems.length ? `refused: invalid batch, nothing was run.\n  ${problems.slice(0, 8).join('\n  ')}` : null;
}

export function omegaBatch(args, runProcess, hooks) {
  // MCP calls are permission-checked under their own name, so a shell/edit deny
  // on the caller does not reach a batch step. Refuse content writes here.
  const objection = guardSteps(args && args.steps, args && args.allowWrite);
  if (objection) return { isError: true, text: objection };

  const steps = args.steps;
  if (!Array.isArray(steps) || !steps.length) {
    return Promise.resolve({ isError: true, text: 'steps must be a non-empty array' });
  }
  const invalid = validateSteps(steps) || validateFiles(args.files);
  if (invalid) return Promise.resolve({ isError: true, text: invalid });
  const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const job = {
    id, pid: process.pid, total: steps.length, done: 0, started: new Date().toISOString(),
    state: 'running', results: [], stopOnError: args.stopOnError !== false,
    cancelRequested: false, current: null,
  };
  // cleanup:true -> at job end, stop whatever the steps left running in the background
  // (a `nohup server &` stays in its step's process group). Opt-in: some steps start
  // services on purpose.
  const leftGroups = new Set();
  let filesDir = null;
  if (Array.isArray(args.files) && args.files.length) {
    filesDir = path.join(JOB_DIR, `${id}.files`);
    for (const f of args.files) {
      const dst = path.join(filesDir, f.path);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, f.content, { mode: 0o700 });
    }
  }
  jobs.set(id, job);
  // Heartbeat: other processes (e.g. bin/forge-wait.mjs) tell a live job from one
  // cut off by a restart by how recently the owner wrote this.
  job.heartbeat = Date.now();
  persistJob(job);
  const beat = setInterval(() => { job.heartbeat = Date.now(); persistJob(job); }, HEARTBEAT_MS);
  beat.unref();

  (async () => {
    for (let i = 0; i < steps.length; i++) {
      if (job.cancelRequested) {
        job.state = 'cancelled';
        job.results.push({
          i: i + 1, label: '(cancelled)', ok: false, status: 'skipped',
          failureType: 'cancelled', note: 'cancel requested before this step', text: '', durationMs: 0,
        });
        break;
      }
      const step = steps[i];
      const label = step.label || step.command_line?.slice(0, 60) || `step${i + 1}`;
      const mode = showMode(step);
      if (mode === 'invalid') {
        job.results.push({
          i: i + 1, label, ok: false, status: 'failed', failureType: 'configuration',
          note: `show must be true, false, "tail", "head" or "all" (got ${JSON.stringify(step.show)})`,
          text: '', durationMs: 0,
        });
        job.state = 'failed';
        if (i + 1 < steps.length) {
          job.results.push({
            i: i + 2, label: '(halted)', ok: false, status: 'skipped',
            failureType: 'halted', note: 'configuration', text: '', durationMs: 0,
          });
        }
        break;
      }
      const stepStarted = Date.now();
      job.current = { i: i + 1, label, startedAt: new Date(stepStarted).toISOString() };
      persistJob(job);
      try {
        // Optional retries (0..3) for flaky steps; never retried after a cancel or a bad config.
        const maxTry = 1 + Math.min(3, Math.max(0, Number.isInteger(step.retries) ? step.retries : 0));
        const until = untilConfig(step);
        const deadline = until ? stepStarted + until.timeout : 0;
        let r, ok, note, failureType, attempts = 0, again;
        do {
          attempts++;
          if (until) job.current.poll = attempts;
          r = await runProcess({
            command_line: step.command_line,
            // A poll may not outlive the wait by much: cap it at the time left (at least 5 s).
            timeout: until
              ? Math.min(parseDuration(step.timeout) ?? 120000, Math.max(5000, deadline - Date.now()))
              : step.timeout,
            cwd: step.cwd,
            stdin: step.stdin,
            environment: filesDir ? { ...step.env, OMEGA_FILES: filesDir } : step.env,
            inlineLimit: STEP_INLINE,
            onSpawn: (kill) => activeKills.set(id, kill),
          });
          activeKills.delete(id);
          if (r.pgid) leftGroups.add(r.pgid);
          // Assertions run on the FULL output, not the truncated preview: a
          // marker in the middle of a long log must still count.
          const full = r.full ?? r.text;
          ok = !r.isError;
          note = '';
          failureType = ok ? null : 'process';
          if (job.cancelRequested && !ok) { failureType = 'cancelled'; note = 'killed by cancel'; }
          if (ok && step.expect) {
            const miss = checkExpect(step.expect, full, step.cwd);
            if (miss) { ok = false; [failureType, note] = miss; }
          }
          again = !ok && !job.cancelRequested && failureType !== 'configuration';
          if (again && until) {
            const why = untilStop(until, r, full);
            if (why || Date.now() + until.every > deadline) {
              again = false;
              failureType = why ? 'until-stop' : 'until-timeout';
              note = `${why || `not met within ${Math.round(until.timeout / 1000)}s`}${note ? `; last poll: ${note}` : ''}`;
            } else {
              job.current.last = `exit=${r.exitCode ?? '?'}${lastLine(full) ? ` ${lastLine(full)}` : ''}`;
              await new Promise((wake) => {
                const t = setTimeout(wake, until.every);
                activeKills.set(id, () => { clearTimeout(t); wake(); });
              });
              activeKills.delete(id);
              if (job.cancelRequested) { again = false; failureType = 'cancelled'; note = 'cancelled between polls'; }
            }
          } else if (again) again = attempts < maxTry;
        } while (again);
        if (until) { if (!ok) note = `${note}; polls=${attempts}`; }
        else if (attempts > 1) note = `${note ? `${note}; ` : ''}attempts=${attempts}`;
        job.results.push({
          i: i + 1,
          label,
          ok,
          status: ok ? 'passed' : failureType === 'cancelled' ? 'cancelled' : 'failed',
          failureType,
          note,
          ...(until ? { polls: attempts } : {}),
          show: mode === 'tail' ? true : mode,
          text: r.text.slice(0, STEP_INLINE),
          ...(mode === 'all' && r.full && r.full.length <= SHOW_ALL_MAX ? { allText: r.full } : {}),
          artifact: r.artifactRef || null,
          fullChars: r.full ? r.full.length : null,
          fullRef: r.full && r.full.length > STEP_INLINE ? r.artifactRef || null : null,
          durationMs: Date.now() - stepStarted,
          exitCode: r.exitCode ?? r.code ?? null,
          signal: r.signal ?? null,
          timedOut: r.timedOut === true,
        });
        if (failureType !== 'cancelled') job.done = i + 1; // a killed step is not done
        if (!ok && (job.stopOnError || job.cancelRequested)) {
          job.state = job.cancelRequested ? 'cancelled' : 'failed';
          if (i + 1 < steps.length) {
            job.results.push({
              i: i + 2, label: '(halted)', ok: false, status: 'skipped',
              failureType: 'halted', note: job.cancelRequested ? 'cancelled' : 'stopOnError', text: '', durationMs: 0,
            });
          }
          break;
        }
      } catch (e) {
        activeKills.delete(id);
        job.results.push({
          i: i + 1, label, ok: false, status: 'failed', failureType: 'internal',
          note: String(e.message), text: '', durationMs: Date.now() - stepStarted,
        });
        job.done = i + 1;
        if (job.stopOnError) { job.state = 'failed'; break; }
      }
      persistJob(job);
    }
    if (args.cleanup === true && leftGroups.size) {
      const alive = (g) => { try { process.kill(-g, 0); return true; } catch { return false; } };
      const live = [...leftGroups].filter(alive);
      for (const g of live) { try { process.kill(-g, 'SIGTERM'); } catch {} }
      if (live.length) {
        await new Promise((res) => setTimeout(res, 1500));
        for (const g of live.filter(alive)) { try { process.kill(-g, 'SIGKILL'); } catch {} }
        job.cleanupNote = `stopped background processes of ${live.length} step(s)`;
      }
    }
    if (job.state === 'running') {
      job.state = job.results.every((r) => r.ok) ? 'success' : 'partial';
    }
    if (filesDir) { try { rmSync(filesDir, { recursive: true, force: true }); } catch { /* best effort */ } }
    job.current = null;
    job.finished = new Date().toISOString();
    clearInterval(beat);
    persistJob(job);
  })();

  // Default: wait for the verdict so one call does submit + result.
  const wait = args.waitMs === undefined ? BATCH_WAIT_DEFAULT : Math.min(BATCH_WAIT_MAX, Math.max(0, Number(args.waitMs) || 0));
  if (wait) {
    return omegaBatchStatus({ id, waitMs: wait, format: args.format, verbose: args.verbose }, { ...hooks, first: true }).then((r) => ({ ...r, data: { jobId: id } }));
  }
  return Promise.resolve({
    isError: false,
    text: `batch started: ${id} (${steps.length} steps)`,
    data: { jobId: id },
  });
}

const FAILED_STATES = new Set(['failed', 'partial', 'cancelled', 'interrupted']);

// hooks: onProgress(line) while waiting; partialMs = answer early with the finished steps
// (see partialMsFor in server.mjs); first = this wait belongs to the omega_batch call itself.
export function omegaBatchStatus(args, hooks = {}) {
  const id = args.id;
  if (args.cancel) {
    const c = omegaBatchCancel({ id });
    if (c.isError) return c;
    return omegaBatchStatus({ id, waitMs: Math.max(Number(args.waitMs) || 0, 5000), format: args.format }, { canceller: true });
  }
  // waitMs blocks so a caller gets the verdict in ONE call (capped by BATCH_WAIT_MAX).
  const waitMs = Math.min(BATCH_WAIT_MAX, Math.max(0, Number(args.waitMs) || 0));
  let sawRunning = false;
  const view = (job) => {
    if (!job) return null;
    // cancelled: the MCP layer reports it as a normal answer; in-process callers (omega_flow)
    // still get isError so a cancelled batch never counts as a passed step.
    return { ...render(job), batch: true, ...(job.state === 'cancelled' ? { cancelled: true } : {}) };
  };
  const render = (job) => {
    const isError = FAILED_STATES.has(job.state);
    if (args.format === 'json') return { isError, text: JSON.stringify(job, null, 2) };
    const took = job.finished ? ` (${((Date.parse(job.finished) - Date.parse(job.started)) / 1000).toFixed(1)}s)` : '';
    const head = `batch ${job.id}: ${job.state} ${job.done}/${job.total}${took}${job.cleanupNote ? ` [cleanup: ${job.cleanupNote}]` : ''}`;
    // Success costs one line: the labels are enough to confirm what ran.
    const shown = job.results.filter((r) => r.show && r.ok);
    const name = (r) => `${r.label}${r.polls ? ` (${r.polls} poll${r.polls > 1 ? 's' : ''})` : ''}`;
    // Full-output refs go right under the head line: hosts that truncate a long
    // result keep its start, so a ref at the end would be the first thing lost.
    const whole = (r) => r.show === 'all' && typeof r.allText === 'string';
    const refLines = job.results.filter((r) => r.fullRef && !(r.show && r.ok && whole(r))).map((r) => `  full step ${r.i}: ${r.fullRef} (${r.fullChars} chars)`);
    const showBlocks = (rs) => {
      const out = [];
      for (const r of rs) {
        // Already in the early answer: do not pay for it twice.
        if (r.shownEarly) { out.push(`--- ${r.i} ${r.label} [output was in the earlier partial answer; verbose:true repeats it] ---`); continue; }
        const clipped = (part) => {
          const n = part.filter((l) => /\.\.\. \[\+\d+ chars\]$/.test(l)).length;
          return n ? ` [${n} long line(s) clipped; whole: ${r.fullRef || `omega_batch_status {"id":"${job.id}","verbose":true}`}]` : '';
        };
        if (whole(r)) { const all = showPart(r.allText, 'all'); out.push(`--- ${r.i} ${r.label}${clipped(all)} ---`, ...all); continue; }
        const part = showPart(r.text, r.show, !!r.fullRef);
        // 2026-12-04: a cut "is esbuild installed?" check went unread under a quiet "(cut; full: ...)" and the
        // next batch failed on it. Say how much is missing, in the header, where it cannot be skimmed past.
        const missing = r.fullRef ? Math.max(0, (r.fullChars || 0) - part.join('\n').length) : 0;
        out.push(`--- ${r.i} ${r.label}${r.fullRef ? ` [OUTPUT CUT: ~${missing} of ${r.fullChars} chars not shown; read ${r.fullRef} before acting on it, or rerun with show:"all" (whole up to ${SHOW_ALL_MAX})]` : clipped(part)} ---`, ...part);
      }
      return out;
    };
    if (job.state === 'success' && !args.verbose && shown.length) {
      return { isError: false, text: [`${head}: ${job.results.map(name).join(' | ')}`.slice(0, 600), ...refLines, ...showBlocks(shown)].join('\n') };
    }
    if (job.state === 'success' && !args.verbose) {
      const line = `${head}: ${job.results.map(name).join(' | ')}`.slice(0, 600);
      // A one-line success must still tell you where the full output went,
      // otherwise a 900-line result is unreachable without re-running.
      return { isError: false, text: [line, ...refLines].join('\n') };
    }
    const lines = [job.state === 'cancelled' ? `${head} -- stopped on request; not a pass, not a failure` : head];
    if (job.note) lines.push(`  note: ${job.note}`);
    // Long output of a failed step keeps the failTail view: its first errors would be cut from a plain tail.
    const showsBlock = (r) => !!r.show && (r.ok || !r.fullRef || whole(r));
    // The call that was still waiting when someone cancelled: the cancel call carries the output.
    const brief = job.state === 'cancelled' && sawRunning && !hooks.canceller;
    for (const r of job.results) {
      if (r.ok) { lines.push(`  [ok] ${r.i}. ${name(r)}`); continue; }
      const stopped = r.failureType === 'cancelled' && r.status !== 'skipped';
      const tag = r.status === 'skipped' ? '--' : stopped ? 'cancelled' : 'FAIL';
      lines.push(`  [${tag}] ${r.i}. ${r.label}${r.failureType && !stopped ? ` (${r.failureType})` : ''}${r.note ? ` -- ${r.note}` : ''}`);
      if (r.status === 'skipped' || (stopped && brief)) continue;
      const meta = [`exit=${r.exitCode ?? '?'}`];
      if (r.signal) meta.push(`signal=${r.signal}`);
      if (r.timedOut) meta.push('timedOut');
      if (r.artifact) meta.push(`full: ${r.artifact}`);
      lines.push(`      ${meta.join(' ')}`);
      // A failed step that asked for its output gets it (below), not just a 12-line tail.
      if (showsBlock(r) && !args.verbose) continue;
      for (const l of failTail(r.text)) lines.push(`      ${l}`);
    }
    if (job.state === 'running' && job.current) {
      const c = job.current;
      const secs = Math.round((Date.now() - Date.parse(c.startedAt)) / 1000);
      lines.push(`  [..] ${c.i}. ${c.label} (running ${secs}s${c.poll ? `, poll ${c.poll}` : ''})${c.last ? ` last: ${c.last}` : ''}`);
      lines.push(`  wait more: omega_batch_status {"id":"${job.id}","waitMs":${BATCH_WAIT_MAX}}`);
    }
    // show also counts when the batch did not fully pass, or is still running.
    if (!args.verbose && !brief) {
      const due = job.results.filter(showsBlock);
      const refs = refLines.filter((l) => due.some((r) => l.startsWith(`  full step ${r.i}:`)));
      lines.splice(1, 0, ...refs);
      lines.push(...showBlocks(job.state === 'running' ? due.filter((r) => !r.shownEarly) : due));
      if (job.state === 'running' && jobs.get(job.id) === job) for (const r of due) r.shownEarly = true;
    }
    if (args.verbose) {
      lines.splice(1, 0, ...refLines);
      for (const r of job.results) {
        lines.push(`--- step ${r.i} ${r.label}${r.fullRef ? ` (cut; full: ${r.fullRef})` : ''} ---`, r.text);
      }
    }
    return { isError, text: lines.join('\n') };
  };
  if (waitMs) {
    const started = Date.now();
    let sentKey = null;
    let sentAt = 0;
    return new Promise((resolve) => {
      const tick = () => {
        const job = loadJob(id);
        const waited = Date.now() - started;
        const early = hooks.first && hooks.partialMs > 0 && waited >= hooks.partialMs
          && waited < hooks.partialMs + PARTIAL_WINDOW_MS && job && job.results.length > 0;
        if (!job || job.state !== 'running' || waited >= waitMs || early) {
          resolve(view(job) || { isError: true, text: `no such batch: ${id}` });
          return;
        }
        sawRunning = true;
        if (hooks.onProgress) {
          const key = `${job.done}/${job.current?.i}/${job.current?.poll}`;
          if (key !== sentKey || Date.now() - sentAt >= PROGRESS_EVERY_MS) {
            sentKey = key; sentAt = Date.now();
            try { hooks.onProgress(progressLine(job)); } catch { /* progress must never break the wait */ }
          }
        }
        setTimeout(tick, 300);
      };
      tick();
    });
  }
  const job = loadJob(id);
  if (!job) return { isError: true, text: `no such batch: ${id}` };
  return view(job);
}

export function omegaBatchCancel(args) {
  const id = args.id;
  if (!id) return { isError: true, text: 'id is required' };
  const job = jobs.get(id);
  if (!job) {
    const saved = loadJob(id);
    if (saved) return { isError: true, text: `batch ${id} is already ${saved.state}; only a running job can be cancelled` };
    return { isError: true, text: `no such batch: ${id}` };
  }
  if (job.state !== 'running') return { isError: true, text: `batch ${id} is already ${job.state}` };
  job.cancelRequested = true;
  job.cancelRequestedAt = new Date().toISOString();
  persistJob(job);
  const kill = activeKills.get(id);
  if (kill) kill();
  return {
    isError: false,
    text: `cancellation requested for ${id}; ${kill ? 'the running step was sent SIGTERM (SIGKILL after 2s)' : 'no step is running'}, and no later step will start`,
  };
}

// ---------- omega_read (many files, one call) ----------
// Builtin Read does one file per call, so a 9-file recon costs 9 round trips.
// This packs N files -- each optionally sliced by line range and/or filtered by
// a regex -- into a single capped response. Pure fs, no shell quoting involved.
const READ_DEFAULT_LINES = 120;
const READ_MAX_LINES = 500;
const READ_DEFAULT_MATCHES = 30;
const READ_TOTAL_CAP = 20000;

function boundedInt(value, fallback, min, max) {
  const n = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
  return Math.min(max, Math.max(min, n));
}

// A dependency-free declaration outline, deliberately narrower than an AST.
// It reports only high-confidence, single-line declarations and labels the
// result heuristic so callers do not mistake it for semantic language data.
function sourceOutline(file, lines, max, symbol) {
  const ext = path.extname(file).toLowerCase();
  const common = [
    ['class', /^\s*(?:(?:export|public|private|protected|abstract|sealed|final|static)\s+)*(?:class|record)\s+([A-Za-z_$][\w$]*)/],
    ['interface', /^\s*(?:(?:export|public|private|protected)\s+)*interface\s+([A-Za-z_$][\w$]*)/],
    ['enum', /^\s*(?:(?:export|public|private|protected)\s+)*enum\s+([A-Za-z_$][\w$]*)/],
  ];
  let patterns = common;
  if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
    patterns = [
      ['function', /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/],
      ['type', /^\s*(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/],
      ['namespace', /^\s*(?:export\s+)?(?:namespace|module)\s+([A-Za-z_$][\w$]*)/],
      ['function', /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/],
      ...common,
    ];
  } else if (ext === '.py') {
    patterns = [
      ['function', /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/],
      ['class', /^\s*class\s+([A-Za-z_]\w*)/],
    ];
  } else if (ext === '.go') {
    patterns = [
      ['function', /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/],
      ['type', /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/],
    ];
  } else if (ext === '.rs') {
    patterns = [
      ['function', /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/],
      ['struct', /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)/],
      ['enum', /^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)/],
      ['trait', /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([A-Za-z_]\w*)/],
    ];
  } else if (ext === '.rb') {
    patterns = [
      ['function', /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/],
      ['class', /^\s*class\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)/],
      ['module', /^\s*module\s+([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)/],
    ];
  } else if (ext === '.php') {
    patterns = [
      ['function', /^\s*(?:(?:public|private|protected|static|final|abstract)\s+)*function\s+([A-Za-z_]\w*)/],
      ['trait', /^\s*(?:final\s+|abstract\s+)?trait\s+([A-Za-z_]\w*)/],
      ...common,
    ];
  }
  const found = [];
  for (let i = 0; i < lines.length && found.length < max; i++) {
    for (const [kind, re] of patterns) {
      const match = re.exec(lines[i]);
      if (!match || (symbol && match[1] !== symbol)) continue;
      found.push({ line: i + 1, kind, name: match[1], source: lines[i].trim() });
      break;
    }
  }
  return found;
}

export function omegaRead(args) {
  // Read-tool habits: offset/limit are aliases of startLine/lineCount, top level (with path) or per file;
  // top-level slice options apply to the single-path shorthand.
  const alias = (o) => {
    const r = { ...o };
    if (r.startLine == null && r.offset != null) r.startLine = r.offset;
    if (r.lineCount == null && r.limit != null) r.lineCount = r.limit;
    return r;
  };
  const top = alias(args);
  const { files: _f, baseDir: _b, ...topSpec } = top;
  const list = Array.isArray(args.files) ? args.files.map((f) => (f && typeof f === 'object' ? alias(f) : f))
    : (args.path ? [topSpec] : null);
  if (!list || !list.length) {
    return { isError: true, text: 'files must be a non-empty array of {path, startLine?, lineCount?, pattern?, maxMatches?, contextBefore?, contextAfter?} (a plain path string also works)' };
  }
  // Relative paths resolve against baseDir, NOT the MCP server's own cwd: the
  // server is launched once with a fixed cwd while sessions come and go, so a
  // bare relative path silently resolved against the wrong root.
  const baseDir = path.resolve(
    args.baseDir || process.env.OMEGA_READ_BASE || process.cwd(),
  );
  const relMisses = [];
  const out = [];
  let total = 0;
  let okCount = 0;
  for (const item of list) {
    const spec = typeof item === 'string' ? { path: item } : (item || {});
    const p = spec.path;
    if (!p) { out.push('--- (spec without path, skipped) ---'); continue; }
    if (total >= READ_TOTAL_CAP) { out.push(`--- ${p} NOT READ: total cap ${READ_TOTAL_CAP} chars reached, narrow with startLine/lineCount/pattern ---`); continue; }
    const abs = path.isAbsolute(p) ? p : path.resolve(baseDir, p);
    if (!existsSync(abs)) {
      const why = path.isAbsolute(p)
        ? `${p} NOT FOUND`
        : `${p} NOT FOUND (relative to baseDir ${baseDir} -> ${abs}; pass an absolute path or set baseDir)`;
      if (!path.isAbsolute(p)) relMisses.push(p);
      out.push(`--- ${why} ---`);
      continue;
    }
    let st;
    try { st = statSync(abs); } catch (e) { out.push(`--- ${p} STAT FAILED: ${e.message} ---`); continue; }
    if (!st.isFile()) { out.push(`--- ${p} NOT A FILE ---`); continue; }
    let text;
    try { text = readFileSync(abs, 'utf8'); } catch (e) { out.push(`--- ${p} READ FAILED: ${e.message} ---`); continue; }
    if (text.includes('\0')) { out.push(`--- ${p} BINARY (${st.size} bytes, skipped) ---`); continue; }
    const lines = text.split('\n');
    const remain = READ_TOTAL_CAP - total;
    let chunk;
    if ((spec.outline || spec.symbol) && spec.pattern) {
      out.push(`--- ${p} INVALID SPEC: pattern cannot be combined with outline/symbol ---`);
      continue;
    }
    if (spec.outline || spec.symbol) {
      const max = boundedInt(spec.maxSymbols, 100, 1, 300);
      const maxLineLength = boundedInt(spec.maxLineLength, 500, 1, 2000);
      const symbols = sourceOutline(p, lines, max, spec.symbol);
      const body = symbols.map((s) => `${s.line}: ${s.kind} ${s.name} | ${clipLine(s.source, maxLineLength)}`).join('\n');
      chunk = `=== ${p} heuristic outline${spec.symbol ? ` symbol=${spec.symbol}` : ''}: ${symbols.length} declaration(s) of ${lines.length} lines ===\n${body || '(no declarations found)'}`;
    } else if (spec.pattern) {
      let re;
      try { re = makeRe(spec.pattern, 'im'); } catch (e) { out.push(`--- ${p} BAD PATTERN: ${e.message} ---`); continue; }
      const max = boundedInt(spec.maxMatches, READ_DEFAULT_MATCHES, 1, 100);
      const before = boundedInt(spec.contextBefore, 0, 0, 20);
      const after = boundedInt(spec.contextAfter, 0, 0, 20);
      const maxLineLength = boundedInt(spec.maxLineLength, 500, 1, 2000);
      const hitLines = [];
      for (let i = 0; i < lines.length && hitLines.length < max; i++) {
        if (re.test(lines[i])) hitLines.push(i);
      }
      let body;
      if (!before && !after) {
        body = hitLines.map((i) => `${i + 1}: ${clipLine(lines[i], maxLineLength)}`).join('\n');
      } else {
        const ranges = [];
        for (const i of hitLines) {
          const start = Math.max(0, i - before);
          const end = Math.min(lines.length - 1, i + after);
          const last = ranges[ranges.length - 1];
          if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
          else ranges.push({ start, end });
        }
        body = ranges.map(({ start, end }) => {
          const numbered = [];
          for (let i = start; i <= end; i++) numbered.push(`${i + 1}: ${clipLine(lines[i], maxLineLength)}`);
          return `--- lines ${start + 1}..${end + 1} ---\n${numbered.join('\n')}`;
        }).join('\n--\n');
      }
      const context = before || after ? ` context=-${before}/+${after}` : '';
      chunk = `=== ${p} pattern=/${spec.pattern}/ ${hitLines.length} match(es) of ${lines.length} lines${context} ===\n${body}`;
    } else {
      const start = Math.max((spec.startLine || 1) - 1, 0);
      const count = Math.min(spec.lineCount || READ_DEFAULT_LINES, READ_MAX_LINES);
      const slice = lines.slice(start, start + count);
      chunk = `=== ${p} lines ${start + 1}..${start + slice.length} of ${lines.length} ===\n${slice.join('\n')}`;
    }
    const over = chunk.length - remain;
    chunk = chunk.slice(0, remain);
    total += chunk.length;
    out.push(over > 0 ? `${chunk}\n[CUT: ${over} more chars of ${p}; total cap ${READ_TOTAL_CAP}, narrow the slice or read it alone]` : chunk);
    okCount++;
  }
  if (okCount === 0 && relMisses.length) {
    out.push(`\nHINT: ${relMisses.length} relative path(s) missed against baseDir ${baseDir}. `
      + 'The MCP server cwd is NOT the session directory. Retry with absolute paths, '
      + 'or pass baseDir=<the project dir> / set OMEGA_READ_BASE.');
  }
  return { isError: okCount === 0, text: `omega_read: ${okCount}/${list.length} file(s), ${total} chars (cap ${READ_TOTAL_CAP}${okCount ? `, base ${baseDir}` : ''})\n\n${out.join('\n\n')}` };
}

// ---------- omega_grep (server-side search) ----------
// Recon currently costs a subagent plus one omega_read per file. A capped
// path:line search answers "where is X" in one call without touching context.
// ripgrep when present, grep -rn fallback (some hosts have no rg). Read-only.
const GREP_MAX_MATCHES = 100;
const GREP_TOTAL_CAP = 8000;
const GREP_CAPTURE_CAP = 250000;

// `dir` and `include` are the parameter names, but callers reach for the builtin
// grep/read names instead -- passing `path` here used to be silently ignored, so
// the search ran against baseDir (the server cwd) and returned a confident,
// completely unrelated result set. A wrong-but-plausible answer is worse than
// an error, so name the near-misses and refuse instead of guessing.
const GREP_ALIASES = { path: 'dir', file: 'include', glob: 'include' };

export function omegaGrep(args, opts = {}) {
  const pattern = args.pattern;
  if (!pattern) return Promise.resolve({ isError: true, text: 'pattern is required' });
  const wrong = Object.keys(GREP_ALIASES).filter((k) => args[k] !== undefined);
  if (wrong.length) {
    return Promise.resolve({
      isError: true,
      text: `unknown parameter(s) for omega_grep: ${wrong.join(', ')}. `
        + wrong.map((k) => `"${k}" -> use "${GREP_ALIASES[k]}"`).join('; ')
        + '. omega_grep searches with `dir` (directory to search) and `include` (glob filter); '
        + 'refusing rather than silently searching the wrong place.',
    });
  }
  const baseDir = path.resolve(args.baseDir || process.env.OMEGA_READ_BASE || process.cwd());
  const dir = path.isAbsolute(args.dir || '') ? args.dir : path.resolve(baseDir, args.dir || '.');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return Promise.resolve({ isError: true, text: `dir not found or not a directory: ${dir} (baseDir ${baseDir})` });
  }
  const max = boundedInt(args.maxMatches, 30, 1, GREP_MAX_MATCHES);
  const before = boundedInt(args.contextBefore, 0, 0, 5);
  const after = boundedInt(args.contextAfter, 0, 0, 5);
  const maxLineLength = boundedInt(args.maxLineLength, 500, 1, 2000);
  const asList = (value) => value === undefined ? [] : (Array.isArray(value) ? value : [value]);
  const includes = asList(args.include).filter((v) => typeof v === 'string' && v);
  const excludes = asList(args.exclude).filter((v) => typeof v === 'string' && v);
  // 2026-10-01: searching $HOME failed two ways at once. TCC-protected trees
  // (Photos Library, Library/Caches, ...) made rg exit 2, and omegaGrep treated
  // any exit >=2 as a hard error -- so one unreadable subtree DISCARDED an
  // otherwise complete result set. Measured: the same search over $HOME did
  // not finish in 120s; with these excludes it returns in 0.05s.
  //
  // Two independent fixes, both needed. (1) Never walk the OS media/library
  // trees -- they hold no source and are the only TCC-blocked paths in practice.
  // (2) exit 2 must not discard results (see the close handler below): rg reports
  // "found matches AND hit unreadable dirs" as 2, which is a partial success, not
  // a failure. Default excludes alone would not have fixed a stray chmod 000 dir
  // inside a normal tree.
  //
  // Opt out with OMEGA_GREP_NO_DEFAULT_EXCLUDES=1 when a search really must
  // descend into those trees (e.g. auditing a Photos backup).
  const defaultExcludes = process.env.OMEGA_GREP_NO_DEFAULT_EXCLUDES === '1'
    ? []
    : ['Library/**', 'Pictures/**', 'Music/**', 'Movies/**', '.Trash/**'];
  return new Promise((resolve) => {
    let useRg = false;
    // OMEGA_FORCE_GREP=1 exercises the fallback on a host that has rg. The two
    // engines must answer identically, so being able to pin the slow path is
    // what makes that claim testable instead of a hope -- and it is the only way
    // to reproduce a Linux-side regex bug from macOS. `opts.forceGrep` is the
    // in-process form used by the parity test (env is read at spawn time only).
    const forceGrep = opts.forceGrep === true || process.env.OMEGA_FORCE_GREP === '1';
    if (!forceGrep) {
      try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); useRg = true; } catch { /* fallback */ }
    }
    let cmd, cmdArgs;
    if (useRg) {
      cmdArgs = ['--line-number', '--no-heading', '--color=never', '-e', pattern];
      if (args.ignoreCase) cmdArgs.push('--ignore-case');
      if (args.literal) cmdArgs.push('--fixed-strings');
      if (args.word) cmdArgs.push('--word-regexp');
      if (before) cmdArgs.push('-B', String(before));
      if (after) cmdArgs.push('-A', String(after));
      for (const include of includes) cmdArgs.push('--glob', include);
      for (const exclude of excludes) cmdArgs.push('--glob', `!${exclude}`);
      for (const exclude of defaultExcludes) cmdArgs.push('--glob', `!${exclude}`);
      cmdArgs.push('--', dir);
      cmd = 'rg';
    } else {
      // -E is mandatory, not an optimization: the documented contract is "regex
      // (rg) / pattern (grep fallback)", and the tool description promises rg
      // semantics. Without -E, grep applies BRE, where `a|b` is a literal pipe:
      // the call returns "(no matches)" and exit 1 for a file that DOES contain
      // both alternatives. A silent wrong answer is worse than an error, so the
      // fallback must speak the same regex dialect as the primary path.
      //
      // Exactly ONE matcher flag, never both. GNU grep >= 3.7 treats `-E -F` as
      // "conflicting matchers specified" and exits 2, while BSD grep silently
      // lets the last one win. Passing both therefore made literal:true work on
      // macOS and fail on Linux, and
      // invisible to a Mac-only suite. -F already implies fixed strings, so
      // literal mode drops -E entirely; -w composes with either.
      cmdArgs = ['-rn', '-I'];
      if (args.literal) cmdArgs.push('-F');
      else cmdArgs.push('-E');
      if (args.ignoreCase) cmdArgs.push('-i');
      if (args.word) cmdArgs.push('-w');
      if (before) cmdArgs.push('-B', String(before));
      if (after) cmdArgs.push('-A', String(after));
      for (const include of includes) cmdArgs.push(`--include=${include}`);
      for (const exclude of defaultExcludes) {
        // grep has no `--exclude=X/**` form, so exclude the tree by its top
        // component name -- the same set rg skips via the glob above.
        const name = exclude.replace(/\/\*\*.*$/, '').split('/').filter(Boolean).pop();
        if (name) cmdArgs.push(`--exclude-dir=${name}`);
      }
      for (const exclude of excludes) {
        cmdArgs.push(`--exclude=${exclude}`);
        const dirPattern = exclude.replace(/\/\*\*.*$/, '').split('/').filter(Boolean).pop();
        if (dirPattern) cmdArgs.push(`--exclude-dir=${dirPattern}`);
      }
      cmdArgs.push('-e', pattern, '--', dir);
      cmd = 'grep';
    }
    const child = spawn(cmd, cmdArgs, { cwd: baseDir });
    if (process.env.OMEGA_GREP_TRACE === '1') {
      // Escape hatch for asserting on the exact argv across platforms. The
      // suite's output assertions cannot see this class of bug: BSD grep
      // tolerates a flag combination GNU grep rejects, so the same call passes
      // on macOS and fails on Linux. Dumping argv makes the difference
      // assertable in one place instead of re-discovered per host.
      process.stderr.write(`OMEGA_GREP_TRACE ${JSON.stringify([cmd, ...cmdArgs])}\n`);
    }
    let out = '';
    let err = '';
    let captureTruncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (next) => {
      const room = GREP_CAPTURE_CAP - out.length;
      if (room > 0) out += next.slice(0, room);
      if (next.length > room) captureTruncated = true;
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const t = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, 30000);
    child.on('close', (code, signal) => {
      clearTimeout(t);
      if (timedOut) {
        finish({ isError: true, text: `omega_grep timed out after 30000ms via ${cmd} in ${dir}` });
        return;
      }
      // Both rg and grep use 1 for a clean no-match result and 2+ for errors.
      // But 2 ALSO means "read what it could AND some paths were unreadable"
      // (rg: permission/TCC/symlink-loop; grep -rn: same). Throwing that away
      // loses real matches -- which is why a $HOME search used to return nothing
      // at all. Fixture-verified: rg exits 2 whether or not it matched anything.
      //
      // Exit 2 must therefore be classified, not blanket-treated as failure:
      //   - unreadable paths + (matches or none) -> report, do not error. The
      //     caller gets real results plus a PARTIAL label.
      //   - anything else, e.g. an invalid regex (also exit 2, also no output) ->
      //     stay a hard error, because "no matches" there would be a lie.
      // Keying on stderr rather than on output length is what keeps the second
      // case an error; keying on output length alone masked bad patterns.
      const producedOutput = out.trim().length > 0;
      const unreadablePaths = /permission denied|operation not permitted|too many levels of symbolic links|os error (1|13)\b/i.test(err);
      const partialWalk = code === 2 && (producedOutput || unreadablePaths);
      if (code !== 0 && code !== 1 && !partialWalk) {
        finish({
          isError: true,
          text: `omega_grep failed via ${cmd} (exit ${code}${signal ? `, signal ${signal}` : ''}) in ${dir}\n${err.slice(0, 1000) || '(no stderr)'}`,
        });
        return;
      }
      const all = out.split('\n').filter((l) => l.trim());
      const lines = [];
      let matches = 0;
      const availableMatches = all.filter((line) => /:\d+:/.test(line)).length;
      for (const line of all) {
        const isMatch = /:\d+:/.test(line);
        if (isMatch && matches >= max) break;
        if (isMatch) matches++;
        lines.push(line);
      }
      const text = lines.map((l) => clipLine(l, maxLineLength)).join('\n').slice(0, GREP_TOTAL_CAP);
      const truncated = captureTruncated || availableMatches > max || text.length >= GREP_TOTAL_CAP;
      const context = before || after ? `, context -B${before} -A${after}` : '';
      // Never let a partial walk pass for a complete one: say which paths were
      // skipped so the caller can narrow the search instead of trusting the cap.
      const partial = partialWalk
        ? ' [PARTIAL: some paths were unreadable (permissions/symlink loop) and were skipped'
          + `${defaultExcludes.length && process.env.OMEGA_GREP_NO_DEFAULT_EXCLUDES !== '1' ? `; skipped default trees: ${defaultExcludes.join(', ')}` : ''}]`
        : '';
      const summary = `omega_grep: ${matches} match(es)${truncated ? ' (truncated, narrow pattern/dir)' : ''}${context} via ${cmd} in ${dir}${partial}`;
      finish({ isError: false, text: `${summary}\n\n${text || '(no matches)'}` });
    });
    child.on('error', (e) => { clearTimeout(t); finish({ isError: true, text: e.message }); });
  });
}

// ---------- omega_health (mechanical self-check) ----------
// Turns "is my server fine?" into one call: syntax + hashes of the modules,
// writable scratch dirs, rg/python3 presence, node version.
// HEALTHY means serve-able; anything else lists exactly what is wrong.
export function omegaHealth() {
  const lines = [`node ${process.version} pid=${process.pid}`];
  let ok = true;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const m of ['server.mjs', 'tools-ext.mjs', 'batch-guard.mjs', 'omega-flow.mjs', 'omega-flow-wait.mjs']) {
    const f = path.join(here, m);
    try {
      const buf = readFileSync(f);
      execFileSync(process.execPath, ['--check', f], { stdio: 'ignore' });
      lines.push(`  [ok] ${m} sha256=${createHash('sha256').update(buf).digest('hex').slice(0, 20)}`);
    } catch (e) { ok = false; lines.push(`  [FAIL] ${m} BROKEN: ${String((e && e.message) || e).split('\n')[0]}`); }
  }
  for (const [name, d] of [
    ['jobs', process.env.OMEGA_JOB_DIR || '/tmp/omega-jobs'],
    ['artifacts', process.env.OMEGA_ARTIFACT_DIR || path.join(homedir(), '.omega-mcp/artifacts')],
  ]) {
    try { mkdirSync(d, { recursive: true }); lines.push(`  [ok] ${name} dir writable: ${d}`); }
    catch (e) { ok = false; lines.push(`  [FAIL] ${name} dir NOT writable: ${d} (${e.message})`); }
  }
  let rg = false;
  try { execFileSync('rg', ['--version'], { stdio: 'ignore' }); rg = true; } catch { /* fallback */ }
  // Name the searched PATH and the dirs we would add: "absent" alone sent the
  // 2026-09-30 investigation down a wrong path (assumed rg uninstalled) when
  // the real cause was the server's minimal PATH.
  lines.push(`  [${rg ? 'ok' : '--'}] ripgrep: ${rg ? 'present (omega_grep full speed)'
    : `absent -> omega_grep uses the grep -E fallback (ERE, same dialect); searched PATH=${
      (process.env.PATH || '(unset)').split(pathSep).join(': ')}; add ${
      TOOL_DIRS.filter((d) => !(process.env.PATH || '').split(pathSep).includes(d)).join(', ') || '(already on PATH)'}`}`);
  let py = false;
  try { execFileSync('python3', ['--version'], { stdio: 'ignore' }); py = true; } catch { /* optional */ }
  lines.push(`  [${py ? 'ok' : '--'}] python3: ${py ? 'present (omega_sqlite available)' : 'absent -> omega_sqlite unavailable'}`);
  lines.push(`  extras loaded: ${EXTRA_TOOLS.length} tool definitions`);
  lines.unshift(`health: ${ok ? 'HEALTHY' : 'DEGRADED'}`);
  return { isError: !ok, text: lines.join('\n') };
}

// ---------- omega_sqlite (any db, read-only, zero-dep) ----------
// Takes the db path as a parameter and runs on the python3 stdlib sqlite3
// module, so it works where no sqlite3 CLI exists. Three locks: a SELECT-only
// prefix check, PRAGMA query_only=ON inside the engine, and a read-only URI open.
const WRITE_RE = /^\s*(insert|update|delete|drop|alter|create|replace|truncate|vacuum|attach|detach|pragma\s+\w+\s*=)/i;
const SQLITE_MAX_ROWS = 200;
const SQLITE_TOTAL_CAP = 20000;

export function omegaSqlite(args) {
  let { db } = args;
  let sql = args.sql;
  if (args.sql_b64) sql = Buffer.from(args.sql_b64, 'base64').toString('utf8');
  if (!db) return Promise.resolve({ isError: true, text: 'db is required (path to a sqlite file, e.g. ~/.local/share/opencode/opencode.db)' });
  if (!sql) return Promise.resolve({ isError: true, text: 'sql or sql_b64 is required' });
  if (WRITE_RE.test(sql)) {
    return Promise.resolve({ isError: true, text: 'refused: SELECT / PRAGMA(question) / EXPLAIN / WITH only' });
  }
  if (String(db).startsWith('~/')) db = path.join(homedir(), String(db).slice(2));
  const abs = path.isAbsolute(db) ? db : path.resolve(args.baseDir || process.env.OMEGA_READ_BASE || process.cwd(), db);
  if (!existsSync(abs)) {
    return Promise.resolve({ isError: true, text: `db not found: ${abs}` });
  }
  const py = [
    'import json, sqlite3, sys',
    'db, sql = sys.argv[1], sys.argv[2]',
    "con = sqlite3.connect('file:' + db + '?mode=ro', uri=True)",
    "con.execute('PRAGMA query_only=ON')",
    'cur = con.execute(sql)',
    'cols = [d[0] for d in cur.description] if cur.description else []',
    `rows = cur.fetchmany(${SQLITE_MAX_ROWS})`,
    'print(json.dumps({"columns": cols, "rows": [dict(zip(cols, r)) for r in rows]}, ensure_ascii=False, default=str))',
  ].join('\n');
  return new Promise((resolve) => {
    const child = spawn('python3', ['-c', py, abs, sql], {});
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 30000);
    child.on('close', (code) => {
      clearTimeout(t);
      const text = (out || err || '(no output)').slice(0, SQLITE_TOTAL_CAP);
      resolve({ isError: code !== 0, text: code === 0 ? text : `exit=${code}\n${text}` });
    });
    child.on('error', (e) => { clearTimeout(t); resolve({ isError: true, text: `no python3 on this host: ${e.message}` }); });
  });
}

// ---------- omega_edit (two-phase batch edit) ----------
// The edit version of the omega philosophy: N file edits computed in memory,
// every assertion verified, and only then ALL files written. One failure --
// missing oldString, ambiguous multi-match, mustContain miss -- aborts the
// whole batch with NOTHING WRITTEN, and every problem is reported at once so
// no round is wasted. Returns a per-file diff so judgment stays with the
// caller. By prompt-level rule this is the primary model's tool; subagents
// never touch files.
const EDIT_MAX_FILE = 500000;
const EDIT_DIFF_CAP = 3000;
const EDIT_TOTAL_CAP = 20000;

function editHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

function readUtf8Strict(abs) {
  const bytes = readFileSync(abs);
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const payload = bom ? bytes.subarray(3) : bytes;
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
  } catch {
    throw new Error('file is not valid UTF-8; byte-preserving edit refused');
  }
  return { bytes, text, bom };
}

function encodeUtf8(text, bom) {
  const payload = Buffer.from(text, 'utf8');
  return bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payload]) : payload;
}

function dominantLineEnding(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  const lf = (text.match(/(^|[^\r])\n/g) || []).length;
  if (crlf && !lf) return '\r\n';
  if (lf && !crlf) return '\n';
  return null;
}

function normalizeLineEndings(text, eol) {
  return eol ? text.replace(/\r\n|\r|\n/g, eol) : text;
}

function miniDiff(oldText, newText, ctx = 3) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length - 1, eb = b.length - 1;
  while (ea >= s && eb >= s && a[ea] === b[eb]) { ea--; eb--; }
  if (s > ea && s > eb) return '(no line changes)';
  const lo = Math.max(0, s - ctx);
  const hiA = Math.min(a.length - 1, ea + ctx);
  const hiB = Math.min(b.length - 1, eb + ctx);
  const out = [`@@ lines ${lo + 1}..${hiA + 1} @@`];
  for (let i = lo; i <= hiA; i++) out.push(`${i >= s && i <= ea ? '- ' : '  '}${a[i].slice(0, 500)}`);
  out.push('---');
  for (let i = lo; i <= hiB; i++) out.push(`${i >= s && i <= eb ? '+ ' : '  '}${b[i].slice(0, 500)}`);
  return out.join('\n').slice(0, EDIT_DIFF_CAP);
}

// Hunk diff from known replacement spans (exact, no LCS needed):
// each span carries old/new text; context lines come from the final text.
function spanDiff(newText, spans, ctx = 3) {
  const lines = newText.split('\n');
  const starts = [0];
  for (let i = 0; i < newText.length; i++) if (newText[i] === '\n') starts.push(i + 1);
  const lineOf = (pos) => {
    let lo = 0, hi = starts.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] <= pos) lo = m + 1; else hi = m; }
    return Math.max(0, lo - 1);
  };
  // Whole original lines for a span: the unchanged text before/after it on its lines
  // plus oldStr, so "-" and "+" compare like with like.
  const oldLinesOf = (sp) => {
    const a0 = lineOf(sp.at);
    const endPos = sp.len > 0 ? sp.at + sp.len - 1 : sp.at;
    const a1 = lineOf(endPos);
    const lineEnd = a1 + 1 < starts.length ? starts[a1 + 1] - 1 : newText.length;
    const pre = newText.slice(starts[a0], sp.at);
    const post = sp.at + sp.len < lineEnd ? newText.slice(sp.at + sp.len, lineEnd) : '';
    let t = pre + sp.oldStr + post;
    if (t.endsWith('\n')) t = t.slice(0, -1);
    return t.split('\n');
  };
  const ranges = spans.map((s) => {
    const endPos = s.len > 0 ? s.at + s.len - 1 : s.at;
    return {
      l0: Math.max(0, lineOf(s.at) - ctx),
      l1: Math.min(lines.length - 1, lineOf(endPos) + ctx),
      a0: lineOf(s.at), a1: lineOf(endPos),
      span: s,
    };
  }).sort((x, y) => x.l0 - y.l0 || x.a0 - y.a0);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.l0 <= last.l1 + 1) {
      last.l1 = Math.max(last.l1, r.l1);
      last.spans.push(r);
    } else merged.push({ l0: r.l0, l1: r.l1, spans: [r] });
  }
  const hunks = merged.map((h, hi) => {
    const byLine = new Map();
    for (const r of h.spans) for (let l = r.a0; l <= r.a1; l++) byLine.set(l, r.span);
    const out = [`@@ lines ${h.l0 + 1}..${h.l1 + 1} (hunk ${hi + 1}/${merged.length}) @@`];
    const emittedOld = new Set();
    for (let l = h.l0; l <= h.l1; l++) {
      const sp = byLine.get(l);
      if (sp && !emittedOld.has(sp)) {
        emittedOld.add(sp);
        for (const ol of oldLinesOf(sp)) out.push(`- ${ol.slice(0, 500)}`);
      }
      out.push(`${sp ? '+ ' : '  '}${(lines[l] ?? '').slice(0, 500)}`);
    }
    return out.join('\n');
  });
  let used = 0;
  const keptH = [];
  for (const hk of hunks) {
    if (used + hk.length > EDIT_DIFF_CAP && keptH.length) break;
    keptH.push(hk); used += hk.length;
  }
  if (keptH.length < hunks.length) keptH.push(`... (${hunks.length - keptH.length} more hunk(s) truncated, EDIT_DIFF_CAP=${EDIT_DIFF_CAP})`);
  return keptH.join('\n');
}

// A miss in 1 of 32 edits used to mean sending all 32 again (~6000 tokens). The failed call is kept in
// memory (never on disk: it is file content), so the caller sends only what was wrong. The merged call
// runs through the same checks from scratch.
const EDIT_RETRY_MAX = 20;
const editRetries = new Map(); // retry id -> args
export function omegaEdit(args) {
  let call = args || {};
  if (call.retry) {
    const saved = editRetries.get(call.retry);
    if (!saved) return { isError: true, text: `no saved edit for retry ${call.retry} (kept in memory for the last ${EDIT_RETRY_MAX} failed calls; gone after a server restart). Send the full edits.` };
    const { retry, fix = {}, edits: extra, ...over } = call;
    if (!fix || typeof fix !== 'object' || Array.isArray(fix)) return { isError: true, text: 'fix must be an object {"<edit number>": {changed fields} or null to drop that edit}' };
    const unknown = Object.keys(fix).filter((k) => !/^[1-9]\d*$/.test(k) || Number(k) > saved.edits.length || (fix[k] !== null && typeof fix[k] !== 'object'));
    if (unknown.length) return { isError: true, text: `fix: bad entry ${unknown.join(', ')}; keys are edit numbers 1..${saved.edits.length}, values {changed fields} or null` };
    const edits = saved.edits.flatMap((e, i) => (fix[i + 1] === null ? [] : [{ ...e, ...fix[i + 1] }]));
    call = { ...saved, ...over, edits: [...edits, ...(Array.isArray(extra) ? extra : [])] };
  }
  const res = applyEdits(call);
  const list = Array.isArray(call.edits) ? call.edits : [];
  if (res.isError && list.length > 1 && /^edit: FAILED/.test(res.text)) {
    const id = `retry-${randomUUID().slice(0, 8)}`;
    editRetries.set(id, call);
    if (editRetries.size > EDIT_RETRY_MAX) editRetries.delete(editRetries.keys().next().value);
    const n = (res.text.match(/^\[FAIL\] #(\d+)/m) || [])[1] || '1';
    res.text = res.text.replace('\n', `\nDo not resend all ${list.length}: omega_edit {"retry":"${id}","fix":{"${n}":{"oldString":"..."}}} keeps the rest (null drops an edit)\n`);
  } else if (!res.isError && args && args.retry && call.dryRun !== true) editRetries.delete(args.retry);
  return res;
}
// Many verified-but-void edits are one line; the failures are what the caller has to read.
function voidReport(report) {
  const okLines = report.filter((l) => l.startsWith('[ok]'));
  if (okLines.length <= 4) return report.map((l) => l.replace(/^\[ok\]/, '[void]'));
  return [...report.filter((l) => !l.startsWith('[ok]')), `[void] ${okLines.length} other edit(s) matched but were not applied`];
}

function applyEdits(args) {
  if (args && args.undo) return omegaUndo({ batchId: args.undo, paths: args.paths, dryRun: args.dryRun });
  const list = Array.isArray(args.edits) ? args.edits : null;
  if (!list || !list.length) {
    return { isError: true, text: 'edits must be a non-empty array of {path, oldString, newString, replaceAll?, mustContain?, mustNotContain?}' };
  }
  const baseDir = path.resolve(args.baseDir || process.env.OMEGA_READ_BASE || process.cwd());
  const dctx = Math.min(15, Math.max(0, args.diffCtx ?? 3)); // context lines per diff hunk
  const createIfMissing = args.createIfMissing === true;
  const pending = new Map(); // abs -> { path, abs, orig, text }: same-file edits chain in order
  const report = [];
  let failed = 0;
  let applied = 0;
  // One undo point per call, so a whole batch of edits can be rolled back together.
  const batchId = `edit-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  for (let i = 0; i < list.length; i++) {
    const tag = `#${i + 1}`;
    const e = list[i] || {};
    const fail = (why) => { failed++; report.push(`[FAIL] ${tag} ${e.path || '(no path)'}: ${why}`); };
    if (!e.path || typeof e.oldString !== 'string' || typeof e.newString !== 'string') {
      fail('path/oldString/newString are all required'); continue;
    }
    if (e.oldString === e.newString) { fail('oldString and newString are identical (no-op)'); continue; }
    const abs = path.isAbsolute(e.path) ? e.path : path.resolve(baseDir, e.path);
    const fileExists = existsSync(abs);
    // An empty oldString is legal ONLY as the seed for a file that does not exist
    // yet. On an existing file it would match at every position, so the ambiguity
    // check below would reject it anyway -- say so here instead. This ordering
    // matters: an earlier blanket `if (!e.oldString)` guard made createIfMissing
    // unreachable, which is exactly the bug the regression suite caught.
    if (!e.oldString && fileExists) {
      fail('oldString is empty, which on an existing file matches everywhere; '
        + 'empty oldString is only accepted to create a missing file (createIfMissing:true)');
      continue;
    }
    if (!fileExists && !createIfMissing) {
      fail(`file not found: ${abs} (pass createIfMissing:true to scaffold a new file in the same two-phase commit)`);
      continue;
    }
    let entry = pending.get(abs);
    if (!entry) {
      let disk;
      let bom = false;
      let originalBytes = null;
      let originalIdentity = null;
      const isNew = !fileExists;
      if (isNew) {
        if (e.oldString !== '') {
          fail('file not found and oldString is not the empty string; a new file must start from oldString:""');
          continue;
        }
        disk = '';
      } else {
        try {
          const st = statSync(abs);
          if (!st.isFile()) { fail('not a file'); continue; }
          if (st.size > EDIT_MAX_FILE) { fail(`file too large (${st.size} bytes, cap ${EDIT_MAX_FILE})`); continue; }
          const decoded = readUtf8Strict(abs);
          disk = decoded.text;
          bom = decoded.bom;
          originalBytes = decoded.bytes;
          originalIdentity = { dev: st.dev, ino: st.ino };
        } catch (err) { fail(`read failed: ${err.message}`); continue; }
        if (disk.includes('\0')) { fail('binary file, refused'); continue; }
      }
      entry = {
        path: e.path,
        abs,
        orig: disk,
        text: disk,
        isNew,
        bom,
        eol: dominantLineEnding(disk),
        originalHash: isNew ? null : editHash(originalBytes),
        originalIdentity,
        originalMode: isNew ? null : statSync(abs).mode & 0o777,
        finalChecks: [],
      };
      pending.set(abs, entry);
    }
    if (e.expectedSha256 !== undefined) {
      if (!/^[a-f0-9]{64}$/i.test(e.expectedSha256)) {
        fail('expectedSha256 must be a 64-character hexadecimal SHA-256 digest'); continue;
      }
      if (entry.isNew) {
        fail('expectedSha256 cannot be used for a file that does not exist'); continue;
      }
      if (entry.originalHash !== e.expectedSha256.toLowerCase()) {
        fail(`expectedSha256 mismatch: expected ${e.expectedSha256.toLowerCase()}, found ${entry.originalHash}`); continue;
      }
    }
    const text = entry.text;
    const newString = args.preserveLineEndings === false ? e.newString : normalizeLineEndings(e.newString, entry.eol);
    if (e.oldString === newString) { fail('oldString and normalized newString are identical (no-op)'); continue; }
    const hits = text.split(e.oldString).length - 1;
    if (hits === 0) { fail(`oldString not found (0 matches)${nearMiss(text, e.oldString)}`); continue; }
    if (hits > 1 && !e.replaceAll) { fail(`oldString matches ${hits} times, refusing to guess (pass replaceAll:true to replace every occurrence)`); continue; }
    const at = text.indexOf(e.oldString);
    // Overlap guard (same-file chaining): warn when this match lands inside a
    // region written by an earlier edit in this batch — usually a duplicated
    // oldString or a stale copy. Spans are tracked in evolving-text coordinates.
    const spans = entry.spans || (entry.spans = []);
    const matchEnd = at + e.oldString.length;
    const overlapped = spans.filter((s) => at < s.at + s.len && s.at < matchEnd);
    if (overlapped.length && !e.allowOverlap) {
      report.push(`[warn] ${tag} ${e.path}: oldString overlaps region written by ${overlapped.map((s) => s.tag).join(', ')} — chained anyway, verify intent (pass allowOverlap:true to silence)`);
    }
    const next = e.replaceAll ? text.split(e.oldString).join(newString)
      : text.slice(0, at) + newString + text.slice(at + e.oldString.length);
    const need = (v) => (Array.isArray(v) ? v : [v]);
    const missContain = e.mustContain !== undefined ? need(e.mustContain).filter((x) => !next.includes(x)) : [];
    if (missContain.length) { fail(`mustContain miss: ${missContain.join(', ')}`); continue; }
    const hitBan = e.mustNotContain !== undefined ? need(e.mustNotContain).filter((x) => next.includes(x)) : [];
    if (hitBan.length) { fail(`mustNotContain hit: ${hitBan.join(', ')}`); continue; }
    let mustMatch = [];
    let mustNotMatch = [];
    try {
      mustMatch = e.mustMatch !== undefined ? need(e.mustMatch).map((x) => makeRe(x, 'm')) : [];
      mustNotMatch = e.mustNotMatch !== undefined ? need(e.mustNotMatch).map((x) => makeRe(x, 'm')) : [];
    } catch (err) { fail(`invalid assertion regex: ${err.message}`); continue; }
    const missMatch = mustMatch.filter((re) => !re.test(next));
    if (missMatch.length) { fail(`mustMatch miss: ${missMatch.map(String).join(', ')}`); continue; }
    const hitMatch = mustNotMatch.filter((re) => re.test(next));
    if (hitMatch.length) { fail(`mustNotMatch hit: ${hitMatch.map(String).join(', ')}`); continue; }
    entry.text = next;
    entry.finalChecks.push({
      tag,
      mustContain: e.mustContain !== undefined ? need(e.mustContain) : [],
      mustNotContain: e.mustNotContain !== undefined ? need(e.mustNotContain) : [],
      mustMatch,
      mustNotMatch,
    });
    // Map pre-existing spans through this replacement (points ascending);
    // drop spans overlapping a replaced region. New spans carry both sides for hunk diffs.
    const oldLen = e.oldString.length, newLen = newString.length;
    let points;
    if (e.replaceAll) {
      points = [];
      let mi = text.indexOf(e.oldString);
      while (mi !== -1) { points.push(mi); mi = text.indexOf(e.oldString, mi + oldLen); }
    } else points = [at];
    const kept = [];
    for (const s of spans) {
      let shift = 0, dead = false;
      for (const p of points) {
        if (s.at + s.len <= p) break;
        if (s.at >= p + oldLen) shift += newLen - oldLen;
        else { dead = true; break; }
      }
      if (!dead) { s.at += shift; kept.push(s); }
    }
    if (e.replaceAll) {
      const parts = text.split(e.oldString);
      let npos = 0;
      for (let k = 0; k < parts.length - 1; k++) {
        npos += parts[k].length;
        kept.push({ at: npos, len: newLen, oldStr: e.oldString, newStr: newString, tag });
        npos += newLen;
      }
    } else kept.push({ at, len: newLen, oldStr: e.oldString, newStr: newString, tag });
    entry.spans = kept;
    applied++;
    report.push(`[ok] ${tag} ${e.path} (${e.replaceAll ? `${hits} replacements` : '1 replacement'})`);
  }
  // Re-run every assertion against the final chained text. A later edit cannot
  // silently invalidate a guarantee established by an earlier edit.
  for (const entry of pending.values()) {
    for (const check of entry.finalChecks) {
      const reasons = [];
      const missing = check.mustContain.filter((x) => !entry.text.includes(x));
      const banned = check.mustNotContain.filter((x) => entry.text.includes(x));
      const missingRe = check.mustMatch.filter((re) => !re.test(entry.text));
      const bannedRe = check.mustNotMatch.filter((re) => re.test(entry.text));
      if (missing.length) reasons.push(`mustContain miss: ${missing.join(', ')}`);
      if (banned.length) reasons.push(`mustNotContain hit: ${banned.join(', ')}`);
      if (missingRe.length) reasons.push(`mustMatch miss: ${missingRe.map(String).join(', ')}`);
      if (bannedRe.length) reasons.push(`mustNotMatch hit: ${bannedRe.map(String).join(', ')}`);
      if (reasons.length) {
        failed++;
        report.push(`[FAIL] ${check.tag} ${entry.path}: final assertion failed after chained edits: ${reasons.join('; ')}`);
      }
    }
    const outputBytes = encodeUtf8(entry.text, entry.bom).length;
    if (outputBytes > EDIT_MAX_FILE) {
      failed++;
      report.push(`[FAIL] ${entry.path}: output too large (${outputBytes} bytes, cap ${EDIT_MAX_FILE})`);
    }
  }
  if (failed) {
    // The per-edit [ok] lines below are VOID: two-phase commit means the whole
    // batch was discarded. Printing them as plain [ok] invited reading them as
    // "some edits landed", which is how a lost schema edit went unnoticed for
    // several turns. Say it in the same line the reader already looks at.
    const voided = voidReport(report);
    return { isError: true, text: `edit: FAILED ${applied}/${list.length}, NOTHING WRITTEN (two-phase commit) -- every [void] line below was NOT applied\n${voided.join('\n')}` };
  }
  const dry = args.dryRun === true;
  if (!dry) {
    // Re-read every target immediately before the first write. The edit planning
    // phase is synchronous but another process can still replace a file between
    // the initial read and commit; in that case the whole batch must fail closed.
    const stale = [];
    for (const entry of pending.values()) {
      if (entry.isNew) {
        if (existsSync(entry.abs)) stale.push(`${entry.path}: appeared after planning`);
        continue;
      }
      try {
        const currentStat = statSync(entry.abs);
        if (!currentStat.isFile()
          || currentStat.dev !== entry.originalIdentity.dev
          || currentStat.ino !== entry.originalIdentity.ino) {
          stale.push(`${entry.path}: file identity changed after planning`);
          continue;
        }
        const current = readFileSync(entry.abs);
        const currentHash = editHash(current);
        if (currentHash !== entry.originalHash) {
          stale.push(`${entry.path}: changed after planning (expected sha256 ${entry.originalHash}, found ${currentHash})`);
        }
      } catch (err) {
        stale.push(`${entry.path}: unavailable after planning (${err.message})`);
      }
    }
    if (stale.length) {
      const voided = voidReport(report);
      const failures = stale.map((s) => `[FAIL] ${s}`);
      return {
        isError: true,
        text: `edit: FAILED ${applied}/${list.length}, NOTHING WRITTEN (stale-file protection) -- every [void] line below was NOT applied\n${[...voided, ...failures].join('\n')}`,
      };
    }
    // Stage every output before touching originals. rename is atomic per file;
    // the manifest is durable before the first rename so crashes remain undoable.
    const staged = [];
    try {
      for (const entry of pending.values()) {
        const bytes = encodeUtf8(entry.text, entry.bom);
        if (bytes.length > EDIT_MAX_FILE) throw new Error(`${entry.path}: output too large (${bytes.length} bytes, cap ${EDIT_MAX_FILE})`);
        mkdirSync(path.dirname(entry.abs), { recursive: true });
        const temp = path.join(path.dirname(entry.abs), `.${path.basename(entry.abs)}.omega-${batchId}-${staged.length}.tmp`);
        writeFileSync(temp, bytes, entry.originalMode === null ? undefined : { mode: entry.originalMode });
        if (entry.originalMode !== null) chmodSync(temp, entry.originalMode);
        staged.push({ entry, temp });
      }
    } catch (err) {
      for (const item of staged) try { rmSync(item.temp, { force: true }); } catch {}
      return { isError: true, text: `edit: FAILED ${applied}/${list.length}, NOTHING WRITTEN (staging failed): ${err.message}` };
    }
    try {
      for (const { entry } of staged) {
        if (entry.isNew) snapshotMissing(entry.abs, batchId);
        else snapshotFile(entry.abs, batchId);
      }
      persistSnapManifest(batchId, snapStats.get(batchId) || []);
    } catch (err) {
      for (const item of staged) try { rmSync(item.temp, { force: true }); } catch {}
      snapStats.delete(batchId);
      return { isError: true, text: `edit: FAILED ${applied}/${list.length}, NOTHING WRITTEN (snapshot failed): ${err.message}` };
    }
    const landed = [];
    try {
      for (const item of staged) {
        renameSync(item.temp, item.entry.abs);
        landed.push(item.entry.path);
      }
    } catch (err) {
      const rollbackErrors = [];
      for (const snap of (snapStats.get(batchId) || []).slice(0, landed.length)) {
        try { restoreOne(snap); } catch (rollbackErr) { rollbackErrors.push(`${snap.path}: ${rollbackErr.message}`); }
      }
      for (const item of staged) try { rmSync(item.temp, { force: true }); } catch {}
      return {
        isError: true,
        text: `edit: COMMIT FAILED after ${landed.length}/${staged.length} file(s); snapshots restored${rollbackErrors.length ? `; rollback errors: ${rollbackErrors.join('; ')}` : ''}: ${err.message}`,
      };
    }
  }
  const data = { batchId: dry ? null : batchId, dryRun: dry, applied };
  // Applied edits answer in a few lines: per-file counts, warnings, undo id.
  // Diffs are for previews (dryRun) or when asked for (diff:true).
  if (!dry && !args.diff) {
    const perFile = [...pending.values()].map((s) => {
      const n = report.filter((l) => l.startsWith('[ok]') && l.includes(` ${s.path} `)).length;
      return `  ${s.path}${n > 1 ? ` x${n}` : ''}`;
    });
    const warns = report.filter((l) => !l.startsWith('[ok]'));
    return { isError: false, text: [`edit: ${applied}/${list.length} applied, undo ${batchId}`, ...perFile, ...warns].join('\n').slice(0, EDIT_TOTAL_CAP), data };
  }
  if (!dry) report.push(`undo: omega_edit {"undo":"${batchId}"}`);
  const diffs = [...pending.values()].map((s) => `--- ${s.path} ---\n${s.spans && s.spans.length ? spanDiff(s.text, s.spans, dctx) : miniDiff(s.orig, s.text, dctx)}`);
  return { isError: false, text: `edit: ${applied}/${list.length} ${dry ? 'verified (DRY-RUN, NOTHING WRITTEN)' : 'applied'}\n${report.join('\n')}\n\n${diffs.join('\n\n')}`.slice(0, EDIT_TOTAL_CAP), data };
}

// Tool schemas. Every session pays for these in context, so descriptions stay
// terse: say what is non-obvious, skip what the property name already says.
const S = { type: 'string' };
const B = { type: 'boolean' };
const I = { type: 'integer' };
const SA = { type: 'array', items: S };
const d = (schema, description) => ({ ...schema, description });

export const EXTRA_TOOLS = [
  {
    name: 'omega_batch',
    description: 'Run bash steps in sequence; expect asserts on output/files, so exit=0 is not success. '
      + `Waits up to waitMs (default ${BATCH_WAIT_DEFAULT}, max ${BATCH_WAIT_MAX} ms) for the verdict, else returns a job id for omega_batch_status. `
      + 'cleanup:true stops background processes left by steps. '
      + 'Success is one line; failures show exit code and tail. Output over 4000 chars goes to artifact:// (ref on line 2); expect sees it all. '
      + 'RULES: put related checks in ONE batch as several steps, not one batch per command; '
      + 'success = a marker printed only on success + expect.contains (never echo it unconditionally or after `;`); '
      + 'each step is a fresh shell (absolute cwd, multi-line scripts via stdin); '
      + 'writes allowed only to /tmp, ~/.claude/jobs/<id>/tmp, /dev/null|stdout|stderr or allowWrite dirs (literal paths; $CLAUDE_JOB_DIR is unset in steps; relative targets like `> out.txt` are refused) - edit repo files with omega_edit.',
    inputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              command_line: S,
              label: S,
              cwd: S,
              timeout: d(S, '"30s", "5m" or ms; default 120s'),
              stdin: d(S, 'piped to stdin; avoids shell quoting'),
              show: d({ oneOf: [B, { enum: ['tail', 'head', 'all'] }] }, 'output in the success verdict: true = whole if <=4000 chars, else tail + artifact ref; "head" for summaries/tables at the top; "all" = whole up to 16000 chars (use it for discovery/recon steps). A header saying OUTPUT CUT means you have not seen it: read the ref before acting'),
              retries: d(I, 'rerun a failing step up to N more times (0..3) for flaky commands'),
              until: d({ type: 'object' }, 'poll: rerun command_line until it passes (exit 0 + expect). {every:"30s", timeout:"10m", failExit:[2], failRegex}; fail* stop at once. Use instead of sleep loops'),
              env: { type: 'object', additionalProperties: S },
              expect: {
                type: 'object',
                properties: {
                  contains: d(SA, 'all must appear; use a token printed only on success'),
                  notContains: SA,
                  regex: S,
                  count: d({ type: 'object' }, '{regex|contains, equals|min|max}'),
                  maxLines: I,
                  files: d({ type: 'array' }, 'paths or {path,minBytes} that must exist'),
                },
              },
            },
            required: ['command_line'],
          },
        },
        files: d({ type: 'array' }, '[{path,content}] in $OMEGA_FILES, removed at end'),
        stopOnError: d(B, 'default true'),
        verbose: d(B, 'include every step output in the verdict'),
        waitMs: d(I, `default ${BATCH_WAIT_DEFAULT}, max ${BATCH_WAIT_MAX}; 0 returns at once`),
        cleanup: d(B, 'stop background processes left by the steps when the job ends'),
        allowWrite: d({ type: 'array', items: { type: 'string' } }, 'extra write dirs, inside OMEGA_WRITE_ROOTS'),
      },
      required: ['steps'],
    },
  },
  {
    name: 'omega_batch_status',
    description: `Verdict of an omega_batch job; waitMs (max ${BATCH_WAIT_MAX} ms here) blocks until done. cancel:true kills the running step and stops the job.`,
    inputSchema: {
      type: 'object',
      properties: {
        id: S,
        waitMs: I,
        cancel: B,
        verbose: d(B, 'include every step output'),
        format: { enum: ['text', 'json'] },
      },
      required: ['id'],
    },
  },
  {
    name: 'omega_read',
    description: 'Read many files in one call: line slices, regex-filtered lines with context, or a declaration outline / symbol lookup. Output capped at 20000 chars. '
      + 'RULES: two passes. Pass 1 = ONE call over every likely file (code to change + build script, a similar test, env-dependent config), each with pattern + contextAfter or outline; '
      + 'pass 2 = ONE call for the exact ranges to edit. Never one call per file; prefer pattern excerpts over whole files.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'entries or plain path strings',
          items: {
            type: 'object',
            properties: {
              path: S,
              startLine: I,
              lineCount: d(I, 'max 500'),
              offset: d(I, '= startLine'),
              limit: d(I, '= lineCount'),
              pattern: d(S, 'regex; return only matching lines'),
              maxMatches: I,
              contextBefore: I,
              contextAfter: I,
              maxLineLength: I,
              outline: B,
              symbol: d(S, 'declarations with this name'),
              maxSymbols: I,
            },
          },
        },
        path: d(S, 'single file shorthand; takes the per-file options (startLine/offset, lineCount/limit, pattern...) at top level too'),
        startLine: I,
        lineCount: I,
        offset: d(I, '= startLine'),
        limit: d(I, '= lineCount'),
        pattern: S,
        baseDir: d(S, 'for relative paths (server cwd is not your cwd)'),
      },
    },
  },
  {
    name: 'omega_grep',
    description: 'Search code, return path:line matches (rg, grep -E fallback). Capped output. '
      + 'Takes dir/include (not path). Files known: use omega_read with pattern instead (locate + excerpt in one call). '
      + 'Several unknown locations: run the rg searches together in one omega_batch step, not one grep call each.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: S,
        dir: S,
        baseDir: S,
        include: d({ oneOf: [S, SA] }, 'glob(s), e.g. "*.mjs"'),
        exclude: { oneOf: [S, SA] },
        ignoreCase: B,
        literal: B,
        word: B,
        maxMatches: d(I, 'default 30, max 100'),
        contextBefore: I,
        contextAfter: I,
        maxLineLength: I,
      },
      required: ['pattern'],
    },
  },
  {
    name: 'omega_edit',
    description: 'Exact-string edits across files, all-or-nothing: every edit and assertion is verified in memory before any file is written. '
      + 'oldString must match once unless replaceAll. Returns a short summary and an undo id; diffs only with dryRun or diff:true. '
      + 'undo:"<id>" rolls a previous edit back. '
      + 'RULES: all edits of one change in ONE call (any number of files; createIfMissing + oldString:"" makes new files). On a miss, the hint names the whitespace or diverging line: fix it with retry + fix, no re-read, no resend.',
    inputSchema: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: S,
              oldString: S,
              newString: S,
              replaceAll: B,
              mustContain: SA,
              mustNotContain: SA,
              mustMatch: SA,
              mustNotMatch: SA,
              allowOverlap: B,
              expectedSha256: S,
            },
            required: ['path', 'oldString', 'newString'],
          },
        },
        dryRun: B,
        diff: d(B, 'return diffs after applying'),
        diffCtx: d(I, 'context lines, default 3'),
        createIfMissing: d(B, 'oldString:"" creates a new file'),
        preserveLineEndings: B,
        baseDir: S,
        undo: d(S, 'undo id from an earlier edit; other fields ignored'),
        retry: d(S, 'retry id from a failed call; reuses its edits, so send only fix'),
        fix: d({ type: 'object' }, '{"3": {oldString:"..."}, "5": null} by edit number'),
        paths: d(SA, 'with undo: restore only these'),
      },
    },
  },
  {
    name: 'vfs_local_write',
    description: 'Write a file atomically without shell quoting. One of content / content_b64 / content_file.',
    inputSchema: {
      type: 'object',
      properties: {
        path: S,
        content: S,
        content_b64: S,
        content_file: S,
        append: B,
        expectedSha256: d(S, 'only overwrite this exact content'),
        requireMissing: d(B, 'refuse if the file exists'),
      },
      required: ['path'],
    },
  },
  {
    name: 'omega_sqlite',
    description: 'Read-only SQL on any sqlite file (max 200 rows).',
    inputSchema: {
      type: 'object',
      properties: { db: S, sql: S, sql_b64: S, baseDir: S },
      required: ['db'],
    },
  },
  {
    name: 'omega_health',
    description: 'Self-check of this server; verdict on line 1.',
    inputSchema: { type: 'object', properties: {} },
  },
];
