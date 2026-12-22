// Regression suite for the omega MCP guard and tool surfaces.
//
// Every case here is a bug that actually shipped. The REFUSE list is the
// important half: a guard that refuses honest work gets routed around, which
// costs more than the escape it prevents. The ALLOW list pins the 2026-09-28
// false positive where `node -e "... => ..."` was read as a redirection.
//
// Run: node mcp/batch-guard.test.js
import { inspectCommand, guardSteps } from './batch-guard.mjs';

let pass = 0;
const failures = [];

function mustRefuse(cmd, why) {
  const r = inspectCommand(cmd);
  if (r.ok) failures.push(`EXPECTED REFUSE but allowed: ${cmd}\n    reason: ${why}`);
  else pass++;
}

function mustAllow(cmd, why) {
  const r = inspectCommand(cmd);
  if (!r.ok) failures.push(`EXPECTED ALLOW but refused: ${cmd}\n    reason: ${why}\n    guard said: ${r.problems.join('; ')}`);
  else pass++;
}

// ---- direct redirects -------------------------------------------------
mustRefuse('echo x > /etc/passwd', 'plain absolute redirect');
mustRefuse('echo x > /etc/x', 'absolute outside /tmp');
mustRefuse('echo x >/etc/x', 'no space after >');
mustRefuse('echo x >> /etc/x', 'append form');
mustRefuse('echo x 2> /etc/x', 'numeric fd form (old regex skipped this)');
mustRefuse('echo x 3>>/etc/x', 'numeric fd append form');
mustRefuse('echo x &> /etc/x', 'both-streams form');
mustRefuse('echo x >&/etc/x', '>&word is the &> shorthand in bash');
mustRefuse('echo x > /tmp/../etc/passwd', 'dot-dot escape through the /tmp allowlist');
mustRefuse('echo x > /tmp/a/../../etc/x', 'two-level escape (macOS /tmp is a symlink)');
mustRefuse('echo x > "$TMPDIR/../etc/x"', '$TMPDIR with a dot-dot segment');
mustAllow('echo x > "$TMPDIR"', 'bare $TMPDIR is allowed');
mustAllow('echo x > "$TMPDIR/f.txt"', 'plain name under $TMPDIR');
mustAllow('echo x > /tmp/f', 'tmp is allowed');
mustAllow('echo x > /dev/null', 'dev/null is allowed');
mustAllow('echo x 2>/dev/null', 'fd redirect to /dev/null');
mustAllow('echo "a > b"', 'quoted > is data, not a redirect');
mustAllow('cat /etc/hosts | head -3', 'no write at all');
mustAllow('grep -r foo . ', 'read only');

// ---- 2026-12-03: false refusals mined from real session transcripts -------
const JT = process.env.HOME + '/.claude/jobs/abc123/tmp';
mustAllow(`B=${JT}/lf && echo '{"type":"module"}' > $B/package.json`, 'background job scratch dir via a var');
mustAllow(`echo x > ${JT}/f.log`, 'background job scratch dir');
mustRefuse(`echo x > ${process.env.HOME}/.claude/jobs/abc123/f.log`, 'job dir itself is not scratch');
mustRefuse(`echo x > ${JT}/../../../settings.json`, 'dot-dot out of the job scratch dir');
mustAllow('echo x | tee /dev/stderr | wc -l', 'tee to stderr');
mustAllow(`python3 -c "print(a>b,'gc','ec')"`, 'single quotes nested in a double-quoted program');
mustAllow(`node -e "const r=[...h.matchAll(/<a([^>]*)>/g)].map(a=>a[1]+(a[2]==='1'?'#':''))"`, 'regex + arrows + nested quotes');
mustAllow(`git commit -q -m 'noise: run-on 8-30 -> <=1 beat, cursor 3 -> ~1.5 beats (timeout)'`, 'arrow text in a commit message');
mustAllow(`node -e "console.log(out.match(/<h[\\s\\S]*?<\\/h>/)?.[0].replace(/\\s+/g,' '))"`, 'regex literal ending in >/');
mustAllow(`perl -ne 'print if />/Ig'`, 'regex flags are not a file');
mustRefuse(`python3 -c "open('x','w'); import os; os.system('echo x > /etc/x')"`, 'real redirect inside interpreter code');
mustRefuse(`awk '{print > "/etc/x"}' /etc/hosts`, 'awk print into a file');
mustRefuse(`node -e "require('child_process').execSync('echo > ~/.bashrc')"`, 'home file inside code');
mustRefuse(`echo x > "/etc/x"`, 'double-quoted target');
mustRefuse(`echo x >'/etc/x'`, 'single-quoted target');
mustRefuse(`python3 -c "print(1)" > /etc/x`, 'redirect after a quoted program');

// ---- redirect behind a quoted span -----------------------------------
mustRefuse('echo x > "/etc/y"', 'quoted target must report the real name');
mustRefuse("echo x > '/etc/y'", 'single-quoted target');
mustAllow('echo "a > b" | cat', 'quoted data stays data even with > inside');

// ---- interpreter + quoted code (the 2026-09-28 false positives) ------
mustAllow('node -e "items.map(x => x)"', 'arrow function is not a redirection');
mustAllow('node --input-type=module -e "const f = a => a + 1; console.log(f(1))"', 'arrow with body');
mustAllow('python3 -c "print(sum(x for x in range(3)))"', 'generator expression, no >');
mustAllow('node -e "console.log(1 > 0)"', 'numeric comparison in code');
mustAllow('node -e "process.stderr.write(String(2 > 1))" 2>/dev/null', 'fd redirect to /dev/null inside a string');
mustAllow("bash -c 'echo hi > /dev/null'", 'redirect to /dev/null inside an interpreter string');
mustRefuse('eval "echo x > /etc/x"', 'hidden redirect through eval');

// ---- 2026-11-25: variables, heredocs, allowWrite ----------------------
mustAllow('T=/tmp/ask; mkdir -p $T; echo hi > $T/a.txt 2>$T/a.err', 'plain assignment to a /tmp path resolves');
mustAllow('T="/tmp/ask" && cmd > "$T/out"', 'quoted assignment value');
mustRefuse('T=/etc; echo x > $T/x', 'assignment to an outside path is judged as that path');
mustRefuse('T=$(echo /etc); echo x > $T/x', 'unresolvable assignment stays refused');
mustRefuse('echo x > $UNSET/x', 'unknown variable stays refused');
mustAllow("python3 - <<'E'\nbad={k:v for k,v in d.items() if v.get('none',0)>0}\nprint(x >= 1)\nE\necho done", 'quoted heredoc body is stdin data');
mustAllow('python3 - <<E\nif a>0: pass\nE', 'unquoted heredoc body is data too');
mustRefuse("cat <<'E' > /etc/x\nhello\nE", 'redirect on the heredoc command line itself');
mustRefuse("python3 - <<'E'\nx>0\nE\necho y > /etc/x", 'redirect after the heredoc ends');
{
  const env = { OMEGA_WRITE_ROOTS: '/var:/usr/share' };
  const ok = (steps, aw) => guardSteps(steps, aw, env) === null;
  const check = (cond, why) => { if (cond) pass++; else failures.push('allowWrite: ' + why); };
  check(!ok([{ command_line: 'echo x > /var/lib/f' }]), 'no allowWrite: outside path refused');
  check(ok([{ command_line: 'echo x > /var/lib/f' }], ['/var/lib']), 'allowWrite dir inside the ceiling allows it');
  check(ok([{ command_line: 'echo x | tee /var/lib/sub/f' }], ['/var/lib']), 'tee under an allowed dir');
  check(!ok([{ command_line: 'echo x > /var/lib/../../etc/x' }], ['/var/lib']), 'dot-dot escape from an allowed dir');
  check(!ok([{ command_line: 'echo x > /etc/x' }], ['/var/lib']), 'other dirs stay refused');
  check(/outside OMEGA_WRITE_ROOTS/.test(guardSteps([{ command_line: 'true' }], ['/etc'], env)), 'allowWrite outside the ceiling is refused');
  check(/disabled/.test(guardSteps([{ command_line: 'true' }], ['/var'], {})), 'no ceiling configured: allowWrite refused');
  check(/not absolute/.test(guardSteps([{ command_line: 'true' }], ['var'], env)), 'relative allowWrite refused');
  check(/outside/.test(guardSteps([{ command_line: 'true' }], ['/'], { OMEGA_WRITE_ROOTS: '/' })), 'root itself never allowed');
}
mustRefuse('bash -c "echo x > /etc/x"', 'hidden redirect through bash -c');
mustRefuse("awk '{print > \"/etc/x\"}' /etc/hosts", 'awk print > file, nested quotes');
mustRefuse('eval "echo x > /tmp/../etc/x"', 'hidden redirect with dot-dot');
mustAllow("awk '{print $1}' /etc/hosts", 'awk field ref, no redirect');

// ---- symlinks and helpers --------------------------------------------
mustRefuse('ln -s /etc/passwd /tmp/link', 'symlink out of /tmp');
mustRefuse('ln -s /etc /tmp/dirlink', 'symlinked directory out of /tmp');
mustAllow('ln -s /tmp/real /tmp/link', 'symlink inside /tmp');
mustRefuse('echo x | tee /etc/x', 'tee outside /tmp');
mustAllow('echo x | tee /tmp/x', 'tee inside /tmp');
mustRefuse('dd if=/dev/zero of=/etc/x', 'dd of= outside /tmp');
mustAllow('dd if=/dev/zero of=/tmp/x bs=1M count=1', 'dd of= inside /tmp');

// ---- guardSteps wrapping ---------------------------------------------
const bad = guardSteps([{ command_line: 'echo ok' }, { command_line: 'echo x > /etc/x' }]);
if (!bad || !bad.includes('step 2')) failures.push('guardSteps must name the offending step number');
else pass++;
if (guardSteps([{ command_line: 'echo ok > /tmp/x' }]) !== null) failures.push('guardSteps must return null for a clean batch');
else pass++;
if (guardSteps(null) !== null) failures.push('guardSteps must tolerate a null steps array');
else pass++;

// ---- report ----------------------------------------------------------
console.log(`batch-guard: ${pass} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.error('  FAIL ' + f);
  process.exit(1);
}
