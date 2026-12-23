// Output is never cut without saying so; failed batches survive the host's error cut; (?s) prefixes;
// allowWrite on always-writable dirs; pgrep -f does not find its own step; multi-byte output stays whole.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';

process.env.OMEGA_JOB_DIR = mkdtempSync(path.join(tmpdir(), 'omega-jobs-test-'));
process.env.OMEGA_ARTIFACT_DIR = mkdtempSync(path.join(tmpdir(), 'omega-art-test-'));
delete process.env.OMEGA_PARTIAL_MS;
const { handleRequest } = await import('./server.mjs');
const { makeRe } = await import('./tools-ext.mjs');
const { resolveAllowWrite } = await import('./batch-guard.mjs');
const call = async (name, args) => {
  const r = (await handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).result;
  return { text: r.content[0].text, isError: r.isError };
};
const batch = (args) => call('omega_batch', { waitMs: 30000, ...args });
const dir = mkdtempSync(path.join(tmpdir(), 'omega-honest-'));
let cases = 0;
const ok = (name) => { cases++; console.log(`  ok ${name}`); };
const line = (n, end) => `node -e 'console.log("x".repeat(${n})+"${end}")'`;

for (const [show, n, max] of [['all', 3000, 1000], ['all', 9000, 1000], [true, 3000, 300], ['head', 3000, 300]]) {
  const r = await batch({ steps: [{ command_line: line(n, 'END_MARK'), show }] });
  assert.ok(r.text.length < max + 500, `${r.text.length}`); assert.match(r.text, new RegExp(`\\[\\+${n + 8 - max} chars\\]`));
  if (n < 4000) {
    const [, id] = r.text.match(/1 long line\(s\) clipped; whole: omega_batch_status \{"id":"([^"]+)","verbose":true\}/);
    assert.match((await call('omega_batch_status', { id, verbose: true })).text, /xEND_MARK/);
  } else assert.match((await call('artifact', { ref: r.text.match(/whole: (artifact:\S+?combined)/)[1] })).text, /xEND_MARK/);
  ok(`show:${show} clips a ${n}-char line at ${max}, says so, and the pointer has it whole`);
}
{
  const r = await batch({ steps: [{ command_line: line(800, 'END_MARK'), show: 'all' }] });
  assert.match(r.text, /xEND_MARK$/); assert.doesNotMatch(r.text, /clipped/); ok('show:all keeps an 800-char line whole');
}
{
  const r = await batch({ steps: [{ command_line: `seq 60; ${line(1000, 'E')}; seq 1500`, show: 'head' }] });
  assert.match(r.text, /OUTPUT CUT/);
  const h = await batch({ steps: [{ command_line: 'seq 60', show: 'head' }] });
  assert.match(h.text, /\n60$/); ok('head without a ref is whole');
  const c = await batch({ steps: [{ command_line: `seq 1500; ${line(1000, 'E')}`, show: true }] });
  assert.match(c.text, /x{300}\.\.\. \[\+701 chars\]/); ok('a clipped line says how much is missing');
}
{
  const r = await batch({ steps: [{ command_line: `${line(800, 'WHY')}; exit 1` }] });
  assert.equal(r.isError, true); assert.match(r.text, /WHY/); ok('short failure is shown whole');
}
{
  const r = await batch({ stopOnError: false, steps: [{ command_line: 'seq 3000', show: 'all' }, { command_line: 'exit 3' }] });
  assert.equal(r.isError, false); assert.match(r.text, /^NOT A PASS/); assert.match(r.text, /partial 2\/2/); assert.match(r.text, /\[FAIL\] 2\./);
  assert.match(r.text, /\n3000/); ok('long failed batch is not left to the host error cut');
  const s = await batch({ steps: [{ command_line: 'exit 3' }] });
  assert.equal(s.isError, true); ok('short failed batch is still an error');
}
{
  const r = await batch({ steps: [{ command_line: 'printf "A\\nb\\n"', expect: { regex: '(?s)A.*b', count: { regex: '(?i)^a', equals: 1 } } }] });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual([makeRe('(?is)a', 'm').flags, makeRe('(?i)a', 'i').flags, makeRe('(?:a)', 'm').source], ['ims', 'i', '(?:a)']);
  const bad = await batch({ steps: [{ command_line: 'true', expect: { regex: '(' } }] });
  assert.match(bad.text, /invalid batch/); ok('(?s)/(?i) prefixes work, a bad regex is still refused');
}
{
  const env = { OMEGA_WRITE_ROOTS: '/var' };
  for (const d of ['/tmp', '/tmp/omega-jobs', `${homedir()}/.claude/jobs/abc/tmp`]) assert.deepEqual(resolveAllowWrite([d], env), { roots: [] });
  assert.deepEqual(resolveAllowWrite(['/tmp'], {}), { roots: [] });
  for (const d of ['/tmpx', '/etc', '/tmp/../etc', `${homedir()}/.claude/jobs/abc`, `${homedir()}/.claude/jobs/abc/tmp/../../..`]) assert.ok(resolveAllowWrite([d], env).error, d);
  symlinkSync('/etc', `${dir}/esc`);
  assert.ok(resolveAllowWrite([`${dir}/esc`], env).error); assert.ok(resolveAllowWrite(['/etc'], {}).error);
  ok('always-writable dirs accepted in allowWrite, nothing else opened');
}
{
  const r = await batch({ steps: [{ command_line: 'pgrep -f forge_selfmatch_zq9 && echo FOUND_SELF || echo CLEAN; pkill -f forge_selfmatch_zq9; echo ALIVE; env | grep -c __FORGE_CMD', show: 'all', expect: { contains: ['CLEAN', 'ALIVE'], notContains: ['FOUND_SELF'] } }] });
  assert.match(r.text, /ALIVE\n0/); ok('pgrep/pkill -f do not match the step itself');
  const s = await batch({ stopOnError: false, steps: [
    { label: 'multi', command_line: "set -euo pipefail\nf() { echo \"arg:$1\"; }\ncat <<'EOF'\na $x `b` \"c\" 'd'\nEOF\nf \"two  spaces\"", show: 'all' },
    { label: 'stdin', command_line: 'cat', stdin: 'from stdin', show: 'all' },
    { label: 'code', command_line: '(exit 7)' }, { label: 'syntax', command_line: 'if then' }] });
  assert.match(s.text, /a \$x `b` "c" 'd'\narg:two  spaces/); assert.match(s.text, /from stdin/); assert.match(s.text, /exit=7/); assert.match(s.text, /\[FAIL\] 4\. syntax/);
  ok('heredoc, quoting, stdin, exit codes and syntax errors behave as before');
}
{
  const r = await batch({ steps: [{ command_line: `node -e 'const b=Buffer.from("中文");process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),150)'`, show: 'all', expect: { contains: ['中文'] } }] });
  assert.equal(r.isError, false, r.text); ok('a character split over two chunks stays whole');
}
{
  const f = path.join(dir, 'long.txt');
  writeFileSync(f, `${'a'.repeat(5000)}NEEDLE${'b'.repeat(5000)}\nshort\n`);
  const r = await call('omega_read', { files: [{ path: f, pattern: 'NEEDLE' }] });
  assert.match(r.text, /\[\+9506 chars\]/);
  writeFileSync(f, Array.from({ length: 400 }, (_, i) => `${i} ${'z'.repeat(90)}`).join('\n'));
  assert.match((await call('omega_read', { files: [{ path: f, lineCount: 400 }] })).text, /\[CUT: \d+ more chars/); ok('omega_read marks clipped lines and the cap');
  const g = await call('omega_grep', { pattern: 'z', dir, maxLineLength: 50 });
  assert.match(g.text, /\[\+\d+ chars\]/); ok('omega_grep marks clipped lines');
}
{
  const b = await batch({ steps: [{ command_line: `${line(9000, 'NEEDLE')}; seq 5000`, show: true }] });
  const ref = b.text.match(/artifact:\/\/\S+?combined/)[0];
  assert.match((await call('artifact', { ref, startLine: 1, lineCount: 1 })).text, /xNEEDLE/); ok('artifact shows one long line whole');
  assert.match((await call('artifact', { ref, regex: '(?i)needle', context: 10, maxMatches: 1 })).text, /NEEDLE/);
  const many = await batch({ steps: [{ command_line: `node -e 'for(let i=0;i<90;i++)console.log("y".repeat(2000)+"PIN"+"y".repeat(2000))'`, show: true }] });
  const t = (await call('artifact', { ref: many.text.match(/artifact:\/\/\S+?combined/)[0], regex: 'PIN', context: 0, maxMatches: 60 })).text;
  assert.equal((t.match(/PIN/g) || []).length >= 50, true); assert.match(t, /chars before\]/); ok('a clipped artifact line is centred on its match');
}
{ // omega_edit: after a miss, send only the wrong edit again
  const { readFileSync } = await import('node:fs');
  const f = path.join(dir, 'e.txt');
  const start = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
  writeFileSync(f, start);
  const E = (a) => ({ path: f, oldString: a, newString: a.toUpperCase() });
  const edits = ['one', 'two', 'three', 'four', 'five', 'sixx', 'seven'].map(E);
  const r = await call('omega_edit', { edits });
  assert.equal(r.isError, true); assert.equal(readFileSync(f, 'utf8'), start);
  assert.match(r.text, /\[FAIL\] #6/); assert.match(r.text, /\[void\] 6 other edit\(s\)/); assert.match(r.text, /"fix":\{"6":/);
  const id = r.text.match(/retry-[0-9a-f]+/)[0];
  assert.match((await call('omega_edit', { retry: id, fix: { 9: {} } })).text, /edit numbers 1\.\.7/);
  assert.match((await call('omega_edit', { retry: 'retry-nope', fix: {} })).text, /Send the full edits/);
  const again = await call('omega_edit', { retry: id, fix: { 6: { oldString: 'zzz' } } });
  assert.equal(again.isError, true); assert.equal(readFileSync(f, 'utf8'), start);
  const id2 = again.text.match(/retry-[0-9a-f]+/)[0];
  const dry = await call('omega_edit', { retry: id2, dryRun: true, fix: { 6: { oldString: 'six' } } });
  assert.equal(dry.isError, false, dry.text); assert.equal(readFileSync(f, 'utf8'), start);
  const good = await call('omega_edit', { retry: id2, fix: { 6: { oldString: 'six', newString: 'SIX' }, 7: null } });
  assert.equal(good.isError, false, good.text);
  assert.equal(readFileSync(f, 'utf8'), 'ONE\nTWO\nTHREE\nFOUR\nFIVE\nSIX\nseven\n');
  const undo = good.text.match(/edit-[a-z0-9]+-[0-9a-f]+/)[0];
  assert.equal((await call('omega_edit', { undo })).isError, false); assert.equal(readFileSync(f, 'utf8'), start);
  ok('omega_edit retry + fix: only the wrong edit is sent again');
  // the file changed in between: the retry is checked against the file as it is now
  writeFileSync(f, start.replace('one', 'uno'));
  const stale = await call('omega_edit', { retry: id, fix: { 6: { oldString: 'six' } } });
  assert.equal(stale.isError, true); assert.match(stale.text, /\[FAIL\] #1 /); assert.match(readFileSync(f, 'utf8'), /^uno\ntwo/);
  ok('a retry is verified against the current file');
}
rmSync(dir, { recursive: true, force: true });
console.log(`HONEST_OUTPUT_OK ${cases}`);
