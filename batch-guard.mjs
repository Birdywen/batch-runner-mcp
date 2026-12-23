// Hard boundary for omega_batch, added 2026-09-27.
//
// MCP tool calls are permission-evaluated under their own action name -- the log
// shows permission=omega_omega_batch, entirely separate from permission=bash.
// So a subagent configured with `shell: deny` and `edit: deny` could still write
// anywhere through a batch step, which made "cannot modify files" a promise in a
// system prompt rather than an enforced boundary. This module makes it one.
//
// Scope is deliberately narrow: only explicit content-write channels are refused,
// namely output redirection, tee and dd of=. Writes under /tmp and to /dev/null
// stay allowed so scratch files and silenced output keep working. Note that rm,
// mv and chmod are NOT covered -- this guards against writing content, not
// against destroying it.
//
// This is defence in depth, not a sandbox: the caller can always reach a real
// shell. Its job is to make "I will not write outside /tmp" mechanically true
// for the shapes an agent actually emits, so that a subagent whose shell is
// denied still cannot spill content through a batch step.

import nodePath from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

// A > inside quotes is data, not a redirection, so blank quoted spans first.
// One left-to-right pass (2026-12-03): the old two regexes blanked '...' first,
// even inside a "..." string, so code like "a>b,'x','y'" lost its quote balance
// and its `>` surfaced as a redirect (18 false refusals in real sessions). A
// quoted span sitting right behind a `>` is a redirect TARGET, so it is unwrapped
// instead of blanked (`> "/etc/x"` must still be judged).
function unquote(src) {
  const s = String(src == null ? '' : src);
  let o = '';
  let i = 0;
  const afterRedirect = () => /> *$/.test(o) && !/<> *$/.test(o);
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { o += s.slice(i, i + 2); i += 2; continue; }
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const end = j < 0 ? s.length : j;
      o += afterRedirect() ? s.slice(i + 1, end) : "''";
      i = end + 1;
      continue;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      const end = Math.min(j, s.length);
      o += afterRedirect() ? s.slice(i + 1, end) : '""';
      i = end + 1;
      continue;
    }
    o += c;
    i++;
  }
  return o;
}

// Background Claude Code jobs get a private scratch dir, ~/.claude/jobs/<id>/tmp,
// and are told to use it instead of the shared /tmp. Refusing it (6 real
// refusals) pushed work back into /tmp, the opposite of what it is for.
const JOB_TMP = new RegExp('^' + homedir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/\\.claude/jobs/[^/]+/tmp(?:/|$)');

// Resolve through symlinks. A prefix check on the literal string cannot see that
// `/tmp/link` is a symlink to `/etc/passwd`, so `echo x > /tmp/link` sailed
// through and landed outside. Walk up to the nearest existing ancestor, ask the
// filesystem what it really is, and re-attach the not-yet-created tail.
function realTarget(t) {
  let p = t;
  const tail = [];
  for (let i = 0; i < 40; i++) {
    try {
      return tail.length ? nodePath.join(realpathSync(p), ...tail) : realpathSync(p);
    } catch {
      const parent = nodePath.dirname(p);
      if (parent === p) return t;
      tail.unshift(nodePath.basename(p));
      p = parent;
    }
  }
  return t;
}

// The allowlist is prefix-based, so `/tmp/../etc/passwd` matched `/tmp/\S*` and
// wrote outside /tmp. Normalize first, then decide: resolve against / so an
// absolute target collapses to its real location, and keep $TMPDIR-style
// targets unresolved (they are only legal as themselves).
function targetAllowedIn(t, ctx) {
  if (ctx && ctx.vars && /^\$/.test(t)) t = substVars(t, ctx.vars);
  // A $TMPDIR target is legal only if every segment is a plain name. `[^/]+`
  // alone is not enough: it happily matches `..`, so `$TMPDIR/../etc/x` passed
  // the old `$TMPDIR\S*` tail and again here. Reject dot-segments outright.
  if (/^\$/.test(t)) {
    const rest = t.replace(/^\$\{?TMPDIR\}?/, '');
    if (rest === '') return true;
    if (!rest.startsWith('/')) return false;
    return rest.split('/').slice(1).every((seg) => seg && seg !== '.' && seg !== '..');
  }
  if (!t.startsWith('/')) return false;
  // /dev/stderr is a symlink into /proc/self/fd, so judge the literal name before
  // realpath turns it into /dev/pts/N or pipe:[..] (`tee /dev/stderr` was refused).
  if (/^\/dev\/(null|stdout|stderr|fd\/[0-2])$/.test(t)) return true;
  const real = nodePath.resolve('/', realTarget(t));
  if (/^\/(dev\/(null|stdout|stderr)|tmp\/|private\/tmp\/)/.test(real)) return true;
  if (JOB_TMP.test(real)) return true;
  // allowWrite (2026-11-25): extra roots the caller named for this batch, already checked
  // against the server-side OMEGA_WRITE_ROOTS ceiling and realpath-resolved.
  return !!(ctx && ctx.roots && ctx.roots.some((r) => real === r || real.startsWith(r + '/')));
}

// `T=/tmp/x; echo hi > $T/f` was refused because `$T` is not $TMPDIR. Resolve plain
// assignments made earlier in the same command line (value: a literal path, no
// expansion), so the target is judged as what the shell will really open. Anything
// not resolvable stays a `$...` target and is refused as before (fail closed).
function collectVars(raw) {
  const vars = { HOME: homedir() };
  const re = /(?:^|[;&|\n(]|&&|\|\|)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:'([^'$`]*)'|"([^"$`]*)"|([^\s;&|$`'"()]+))(?=[\s;&|)]|$)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4];
    vars[m[1]] = v.startsWith('~/') ? homedir() + v.slice(1) : v;
  }
  return vars;
}

function substVars(t, vars) {
  return t.replace(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/, (all, name) => (name !== 'TMPDIR' && vars[name] !== undefined ? vars[name] : all));
}

// A heredoc body is data fed to the command's stdin, not shell: `python3 - <<'E'`
// with `x>0` inside was refused as a redirect into `}`. Drop the bodies before the
// scan. An unquoted tag still expands $(...) in its body, so those spans are kept.
function stripHeredocs(raw) {
  return String(raw).replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
    (all, q, tag, rest, body) => {
      const subs = q ? [] : (body.match(/\$\([^)]*\)/g) || []);
      return '<<' + q + tag + q + rest + (subs.length ? '\n' + subs.join('\n') : '') + '\n';
    });
}

// allowWrite roots: each must be absolute and sit inside a root of the server's
// OMEGA_WRITE_ROOTS (colon-separated, set in the MCP config, not by the caller), so a
// subagent cannot grant itself the whole disk. Returns {roots} or {error}.
export function resolveAllowWrite(list, env = process.env) {
  if (list == null || (Array.isArray(list) && !list.length)) return { roots: [] };
  if (!Array.isArray(list)) return { error: 'allowWrite must be an array of absolute directories' };
  const ceiling = String(env.OMEGA_WRITE_ROOTS || '').split(':').filter(Boolean)
    .map((p) => nodePath.resolve('/', realTarget(p.startsWith('~/') ? homedir() + p.slice(1) : p)));
  const roots = [];
  for (const d of list) {
    const s = String(d || '');
    const p = s.startsWith('~/') ? homedir() + s.slice(1) : s;
    if (!p.startsWith('/')) return { error: `allowWrite entry is not absolute: ${s}` };
    const real = nodePath.resolve('/', realTarget(p));
    // Always writable anyway (same test as targetAllowed): naming it is harmless, so do not refuse the batch.
    if (/^\/(private\/)?tmp(\/|$)/.test(real) || JOB_TMP.test(real)) continue;
    if (!ceiling.length) return { error: 'allowWrite is disabled: the server has no OMEGA_WRITE_ROOTS configured' };
    if (real === '/' || !ceiling.some((c) => real === c || real.startsWith(c + '/'))) {
      return { error: `allowWrite entry ${s} is outside OMEGA_WRITE_ROOTS (${ceiling.join(':')})` };
    }
    roots.push(real);
  }
  return { roots };
}

// Find every `>` that really is a redirection and return its target.
//
// The old regex was `/(?:^|[^0-9&>])>>?\s*(\S+)/g`. The [^0-9&>] guard existed so
// that `2>&1` and `&>` would not be mis-read, but as a left boundary it also
// skipped `2>file`, `3>file` and `&>file` -- the numeric-fd and both-streams
// forms, which are exactly the shapes a real escape uses. So parse instead: a
// `>` is a redirection when it is not preceded by `<`, and its target is the
// next non-space run. An fd number may sit between the operator and the target
// (`2>file`, `2>>file`); `>&1` and `&>file` are handled by the same scan.
function redirectTargets(s, code = false) {
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '>' || s[i - 1] === '<') continue;
    // In interpreter code `->` and `=>` are operators (arrows, text like
    // "3 -> ~1.5 beats" in a commit message), never redirections.
    if (code && (s[i - 1] === '-' || s[i - 1] === '=')) continue;
    let j = i + 1;
    if (s[j] === '>') j++;
    // `>&1` and `>&-` duplicate or close a descriptor and name no file. But
    // bash reads `>&word` for ANY other word as the `&>word` shorthand for
    // "both streams", so `>&/etc/x` really does write /etc/x. Only treat it as a
    // descriptor op when a digit or `-` follows.
    if (s[j] === '&') {
      const nx = s[j + 1];
      if (nx === undefined || /[\s\d-]/.test(nx)) continue;
      j++;
    }
    while (j < s.length && /\s/.test(s[j])) j++;
    // Skip a leading fd number: `2>file` parses as > then "2" then target.
    const num = /^\d+/.exec(s.slice(j));
    if (num) j += num[0].length;
    const t = /^\S+/.exec(s.slice(j));
    if (t) out.push(t[0]);
  }
  return out;
}

// `>` inside quotes is invisible to the redirect scan because unquote() blanks
// it -- correct for `echo "a > b"`, wrong when the quoted string is CODE handed
// to something that interprets it. `eval "echo x > /etc/x"` and
// `awk '{print > "/etc/x"}' /etc/hosts` both wrote outside /tmp. When an
// interpreter is present, a quoted `>` is a live redirection, not data.
//
// But not every `>` in code is a redirection, and treating all of them as one
// made the guard refuse honest work: `node -e "items.map(x => x)"` was refused
// for the arrow's `>`, and so was any `2>/dev/null` buried in a string. So the
// quoted body is unwrapped and parsed like shell, and only a target that looks
// like a FILENAME is judged -- `=>` and `a > b` (a JS/shell comparison with a
// bare operand) are operators, not redirections.
const INTERPRETER = /\b(eval|exec|source|bash|sh|zsh|ksh|dash|awk|gawk|mawk|nawk|sed|perl|ruby|php|python3?|node|deno|bun|xargs|env|nice|nohup|setsid|timeout|sudo|command)\b/;

// Only a path-shaped target can name a file, so this is what separates a real
// redirect from a code operator: `1>0`, `x > y` and the `>` of `=>` all have a
// bare operand and stay legal, while `> /etc/x`, `> "$TMPDIR/f"` and `> ~/f`
// name a real file and must be judged. No left-operand inspection needed.
//
// Tightened 2026-12-03 after 19 real false refusals: `~1.5`, a regex literal
// `/Ig` or `/)?.[0]...` were judged as files. `~` now needs `~/`; an absolute
// target must be made of path characters and its first segment must be an
// existing directory (a new file directly under / is not writable anyway).
const PATH_CHARS = /^\/[\w.@%+=:,~-]+(?:\/[\w.@%+=:,~-]*)*$/;
function pathLike(t) {
  if (/^\$/.test(t) || t === '~' || t.startsWith('~/')) return true;
  if (!t.startsWith('/')) return false;
  const p = t.replace(/[;)}\]'"`]+$/, '');
  if (!PATH_CHARS.test(p)) return false;
  try { return statSync('/' + p.split('/')[1]).isDirectory(); } catch { return false; }
}

function quotedFileRedirects(body, targetAllowed) {
  const hits = [];
  // Unwrap nested quotes first: awk's `'{print > "/etc/x"}'` carries its target
  // in a second layer of quotes that the outer scan would otherwise see as one
  // opaque token starting with a quote character.
  const inner = expandRedirectQuotes(String(body));
  for (const t of redirectTargets(inner, true)) {
    if (t.startsWith('&')) continue;
    if (!pathLike(t)) continue;
    hits.push(t);
  }
  return hits;
}

function quotedRedirects(s) {
  const hits = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const body = m[1] !== undefined ? m[1] : m[2];
    if (/[<>]/.test(body)) hits.push(body);
  }
  return hits;
}

// `> "/etc/x"` and `> '$TMPDIR/f'` are real redirections, but unquote() blanks
// the span first, so the scan only ever saw an empty target and refused with a
// useless "redirects into ''" -- failing safe, but rejecting legitimate work.
// Unwrap a quoted span only when it sits directly behind a `>` operator, so
// `echo "a > b"` keeps its `>` as data.
function expandRedirectQuotes(s) {
  return String(s).replace(/>\s*(?:'([^']*)'|"([^"]*)")/g, (all, a, b) => '>' + (a !== undefined ? a : b));
}

export function inspectCommand(cmd, opts = {}) {
  const problems = [];
  const raw = stripHeredocs(String(cmd == null ? '' : cmd));
  const ctx = { vars: collectVars(raw), roots: opts.roots || [] };
  const targetAllowed = (t) => targetAllowedIn(t, ctx);
  const s = unquote(raw);
  let m;

  for (const t of redirectTargets(s)) {
    // `>&1` / `2>&1` duplicate a descriptor, they do not name a file.
    if (t.startsWith('&')) continue;
    if (!targetAllowed(t)) problems.push('redirects into ' + t);
  }

  // Interpreter + quoted `>`: the redirect only exists once the string is run.
  // Judge each path-shaped target on its own merits instead of refusing the
  // whole string, so `node -e "... => ..."` and a buried `2>/dev/null` pass.
  if (INTERPRETER.test(raw)) {
    for (const body of quotedRedirects(raw)) {
      for (const t of quotedFileRedirects(body)) {
        if (!targetAllowed(t)) {
          problems.push(`redirect hidden inside a quoted string handed to an interpreter: ${t}`);
          break;
        }
      }
      if (problems.length) break;
    }
  }

  // A symlink whose target sits outside /tmp turns every later `/tmp/...`
  // redirect into an escape, so refuse to build one in the first place. A
  // relative target is judged against the link's own directory, because that is
  // how the kernel will read it back.
  const ln = /\bln\b((?:\s+-\S+)*)\s+(\S+)(?:\s+(\S+))?/g;
  while ((m = ln.exec(s)) !== null) {
    let operand = m[2];
    if (operand.startsWith('-')) continue; // flags only, no path operand
    if (!operand.startsWith('/')) {
      const linkPath = m[3] && !m[3].startsWith('-') ? m[3] : '/tmp/link';
      const base = linkPath.startsWith('/') ? nodePath.dirname(linkPath) : '/tmp';
      operand = nodePath.resolve(base, operand);
    }
    if (!targetAllowed(operand)) problems.push('symlink pointing outside /tmp at ' + operand);
  }

  const tee = /\btee\b\s+(?:-a\s+)?(\S+)/g;
  while ((m = tee.exec(s)) !== null) {
    if (!targetAllowed(m[1])) problems.push('writes ' + m[1] + ' via tee');
  }

  const dd = /\bdd\b[^;|&]*?\bof=(\S+)/g;
  while ((m = dd.exec(s)) !== null) {
    if (!targetAllowed(m[1])) problems.push('writes ' + m[1] + ' via dd');
  }

  return { ok: problems.length === 0, problems };
}

export function guardSteps(steps, allowWrite, env = process.env) {
  const aw = resolveAllowWrite(allowWrite, env);
  if (aw.error) return 'refused: ' + aw.error;
  const bad = [];
  (steps || []).forEach((st, i) => {
    const r = inspectCommand(st && st.command_line, { roots: aw.roots });
    if (!r.ok) bad.push('  step ' + (i + 1) + ': ' + r.problems.join('; '));
  });
  if (!bad.length) return null;
  return [
    'refused: omega_batch will not write files outside /tmp.',
    bad.join('\n'),
    'Use the builtin write or edit tool for file content: it takes the content as a',
    'parameter so there is no shell quoting to get wrong, it shows a diff, and it is',
    'covered by edit permissions. If you only need scratch output, redirect into /tmp,',
    '~/.claude/jobs/<id>/tmp (literal path) or /dev/null instead, or name the directory in allowWrite (it must lie inside the',
    "server's OMEGA_WRITE_ROOTS: " + (String(env.OMEGA_WRITE_ROOTS || '') || 'none configured') + ').',
  ].join('\n');
}
