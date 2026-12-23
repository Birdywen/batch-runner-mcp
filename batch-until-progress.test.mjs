// until polling, progress notifications, early partial answers, cancelled != failed,
// show on non-success, and no-stdin steps (real runProcess; last part over real stdio).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';

process.env.OMEGA_JOB_DIR = mkdtempSync(path.join(tmpdir(), 'omega-jobs-test-'));
process.env.OMEGA_ARTIFACT_DIR = mkdtempSync(path.join(tmpdir(), 'omega-art-test-'));
delete process.env.OMEGA_PARTIAL_MS;
const here = path.dirname(new URL(import.meta.url).pathname);
const { runProcess, handleRequest } = await import('./server.mjs');
const { omegaBatch, omegaBatchStatus } = await import('./tools-ext.mjs');
const run = (args, hooks) => omegaBatch({ waitMs: 30000, ...args }, runProcess, hooks);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(path.join(tmpdir(), 'omega-until-'));
const nth = (f, n, yes, no) => `c=$(cat ${dir}/${f} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${dir}/${f}; if [ $c -ge ${n} ]; then ${yes}; else ${no}; fi`;
let cases = 0;
const ok = (name) => { cases++; console.log(`  ok ${name}`); };

// ---- until ----
{
  const r = await run({ steps: [{ label: 'w', command_line: nth('a', 3, 'echo READY', 'echo pending; exit 4'), until: { every: '200ms', timeout: '20s' }, expect: { contains: ['READY'] } }, { label: 'after', command_line: 'echo x' }] });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /success 2\/2 .*: w \(3 polls\) \| after$/); ok('until passes on the third poll');
}
{ // exit 0 alone is not enough when expect is set
  const r = await run({ steps: [{ label: 'w', command_line: nth('b', 2, 'echo READY', 'echo pending'), until: { every: '200ms', timeout: '20s' }, expect: { contains: ['READY'] } }] });
  assert.match(r.text, /w \(2 polls\)/); ok('until keeps polling while expect misses');
}
{
  const t0 = Date.now();
  const r = await run({ steps: [{ label: 'w', command_line: 'echo ERROR_ROW; exit 2', until: { every: '5s', timeout: '60s', failExit: 2 } }, { label: 'never', command_line: 'echo NEVER' }] });
  assert.equal(r.isError, true); assert.ok(Date.now() - t0 < 4000);
  assert.match(r.text, /failed 1\/2/); assert.match(r.text, /\[FAIL\] 1\. w \(until-stop\) -- stop condition: exit=2; polls=1/); assert.match(r.text, /ERROR_ROW/);
  ok('failExit stops at once');
}
{
  const r = await run({ steps: [{ label: 'w', command_line: 'echo "state: rejected"; exit 4', until: { every: '5s', timeout: '60s', failRegex: 'reject\\w+' } }] });
  assert.match(r.text, /until-stop\) -- stop condition: failRegex matched "rejected"/); ok('failRegex stops at once');
}
{
  const r2 = await run({ steps: [{ label: 'w', command_line: 'echo still pending', until: { every: '300ms', timeout: '1s' }, expect: { contains: ['DONE'] } }] });
  assert.match(r2.text, /until-timeout\) -- not met within 1s; last poll: expect\.contains failed: DONE; polls=[234]/);
  assert.match(r2.text, /still pending/); ok('timeout reports polls and the last output');
}
{
  const t0 = Date.now();
  const r = await run({ steps: [{ label: 'w', command_line: 'no_such_cmd_xyz', until: { every: '5s', timeout: '60s' } }] });
  assert.match(r.text, /cannot run \(exit=127\)/);
  const r2 = await run({ steps: [{ label: 'w', command_line: 'true', cwd: '/no/such/dir', until: { every: '5s', timeout: '60s' } }] });
  assert.match(r2.text, /cannot run/); assert.ok(Date.now() - t0 < 4000); ok('a check that cannot run stops at once');
}
{ // a hung poll is cut at its step timeout and counted as "not yet"
  const r = await run({ steps: [{ label: 'w', command_line: nth('c', 2, 'echo READY', 'sleep 30'), timeout: '1s', until: { every: '200ms', timeout: '20s' } }] });
  assert.match(r.text, /w \(2 polls\)/); ok('a hung poll does not end the wait');
}
{
  const bad = async (until, re, more = {}) => { const r = await run({ steps: [{ label: 'first', command_line: `touch ${dir}/ran` }, { command_line: 'true', until, ...more }] }); assert.equal(r.isError, true); assert.match(r.text, re); assert.match(r.text, /nothing was run/); };
  await bad('10s', /until must be an object/); await bad({ command: 'x' }, /unknown key\(s\) command/); await bad({ every: 'soon' }, /until\.every/);
  await bad({ timeout: '9h' }, /up to 6h/); await bad({ every: 200, timeout: '20s' }, /every \(200s\) must be shorter/); await bad({ failExit: 0 }, /failExit/); await bad({ failRegex: '(' }, /failRegex invalid/); await bad({}, /cannot be combined/, { retries: 1 });
  const { existsSync } = await import('node:fs'); assert.equal(existsSync(`${dir}/ran`), false);
  const g = await run({ steps: [{ command_line: `echo x > ${homedir()}/nope.txt`, until: {} }] }); assert.match(g.text, /refused/);
  ok('bad until config is refused before anything runs; write guard still applies');
}

// ---- cancel ----
{
  const pending = run({ steps: [{ label: 'a', command_line: 'echo A_OUT', show: true }, { label: 'w', command_line: 'echo TICK; exit 4', until: { every: '30s', timeout: '5m' } }, { label: 'z', command_line: 'echo Z' }] });
  await sleep(900);
  const { readdirSync, readFileSync } = await import('node:fs');
  const job = readdirSync(process.env.OMEGA_JOB_DIR).map((f) => JSON.parse(readFileSync(path.join(process.env.OMEGA_JOB_DIR, f), 'utf8'))).find((j) => j.state === 'running');
  const st = await omegaBatchStatus({ id: job.id });
  assert.match(st.text, /\[\.\.\] 2\. w \(running \d+s, poll 1\) last: exit=4 TICK/); assert.match(st.text, /A_OUT/);
  const t0 = Date.now();
  const c = await omegaBatchStatus({ id: job.id, cancel: true });
  assert.ok(Date.now() - t0 < 3000, 'cancel must wake a sleeping poll');
  assert.match(c.text, /cancelled 1\/3 .*not a pass, not a failure/); assert.match(c.text, /\[cancelled\] 2\. w/); assert.doesNotMatch(c.text, /FAIL/); assert.match(c.text, /TICK/);
  assert.equal(c.cancelled, true); assert.equal(c.isError, true, 'in-process callers must not read it as a pass');
  const w = await pending;
  assert.match(w.text, /\[cancelled\] 2\. w/); assert.doesNotMatch(w.text, /FAIL|TICK|A_OUT/); ok('cancel is its own state; the waiting call stays brief');
  const p = spawn('node', [path.join(here, 'bin/forge-wait.mjs'), job.id], { env: process.env });
  assert.equal(await new Promise((r) => p.on('close', r)), 1); ok('forge-wait does not pass a cancelled job');
}

// ---- show when not everything passed ----
{
  const r = await run({ stopOnError: false, steps: [{ label: 'good', command_line: 'echo GOOD_OUT', show: 'all' }, { label: 'bad', command_line: 'seq 1 30; echo BAD_OUT; exit 1', show: 'all' }, { label: 'quiet', command_line: 'echo QUIET_OUT' }] });
  assert.match(r.text, /partial/); assert.match(r.text, /GOOD_OUT/); assert.match(r.text, /\n1\n2\n/); assert.equal(r.text.match(/BAD_OUT/g).length, 1); assert.doesNotMatch(r.text, /QUIET_OUT/);
  const long = await run({ steps: [{ label: 'long', command_line: 'echo "error: FIRST"; seq 1 3000; exit 1', show: true }] });
  assert.match(long.text, /first error\(s\)[\s\S]*FIRST/); assert.match(long.text, /artifact:\/\//); ok('show works for partial and failed batches');
}

// ---- stdin ----
{
  writeFileSync(`${dir}/hay.txt`, 'NEEDLE\n');
  const r = await run({ steps: [
    { label: 'nostdin', command_line: '[ -p /dev/stdin ] && echo PIPE || echo NOPIPE', expect: { contains: ['NOPIPE'] } },
    { label: 'eof', command_line: 'cat; echo EOF_OK', expect: { contains: ['EOF_OK'] } },
    { label: 'given', command_line: 'cat', stdin: 'GIVEN', expect: { contains: ['GIVEN'] } },
    { label: 'unread', command_line: 'true', stdin: 'x'.repeat(500000) },
    { label: 'rg', command_line: 'if command -v rg >/dev/null; then rg NEEDLE; else echo NEEDLE; fi', cwd: dir, expect: { contains: ['NEEDLE'] } },
  ] });
  assert.match(r.text, /success 5\/5/, r.text); ok('no stdin means /dev/null, so rg searches the directory');
}

// ---- early partial answer ----
{
  const steps = [{ label: 'a', command_line: 'echo EARLY_OUT', show: true }, { label: 'b', command_line: 'sleep 3; echo LATE_OUT', show: true }];
  const r = await run({ steps }, { partialMs: 1000 });
  assert.equal(r.isError, false); assert.match(r.text, /running 1\/2/); assert.match(r.text, /EARLY_OUT/); assert.match(r.text, /wait more: omega_batch_status/);
  const f = await omegaBatchStatus({ id: r.data.jobId, waitMs: 10000 }, { partialMs: 1000 });
  assert.match(f.text, /success 2\/2/); assert.match(f.text, /LATE_OUT/); assert.doesNotMatch(f.text, /EARLY_OUT/); assert.match(f.text, /earlier partial answer/);
  assert.match((await omegaBatchStatus({ id: r.data.jobId, verbose: true })).text, /EARLY_OUT/);
  const one = await run({ steps: [{ label: 'only', command_line: 'sleep 2; echo x' }] }, { partialMs: 500 });
  assert.match(one.text, /success 1\/1/); ok('early answer only when a step has finished; no output is paid for twice');
}

// ---- over the wire ----
{
  const env = { ...process.env, OMEGA_PARTIAL_MS: '1500' };
  const child = spawn('node', [path.join(here, 'server.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const msgs = [];
  createInterface({ input: child.stdout }).on('line', (l) => msgs.push(JSON.parse(l)));
  const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const reply = async (id) => { for (let i = 0; i < 200; i++) { const m = msgs.find((x) => x.id === id); if (m) return m; await sleep(50); } throw new Error(`no reply ${id}`); };
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: 't' } } });
  await reply(1);
  send({ id: 2, method: 'tools/call', params: { name: 'omega_batch', _meta: { progressToken: 'tok' }, arguments: { waitMs: 9000, steps: [{ label: 'a', command_line: 'echo WIRE_A', show: true }, { label: 'w', command_line: 'exit 4', until: { every: '300ms', timeout: '60s' } }] } } });
  const r = await reply(2);
  assert.equal(r.result.isError, false); assert.match(r.result.content[0].text, /running 1\/2[\s\S]*WIRE_A/);
  const prog = msgs.filter((m) => m.method === 'notifications/progress');
  assert.ok(prog.length >= 3, `progress count ${prog.length}`);
  assert.ok(prog.every((p, i) => p.params.progressToken === 'tok' && (i === 0 || p.params.progress > prog[i - 1].params.progress)));
  assert.ok(prog.some((p) => /1\/2 done \| ok: a \| running 2\. w .*poll/.test(p.params.message)), JSON.stringify(prog.at(-1)));
  const n = prog.length; await sleep(800);
  assert.equal(msgs.filter((m) => m.method === 'notifications/progress').length, n, 'no progress after the answer');
  const id = r.result.content[0].text.match(/job-[a-z0-9-]+/)[0];
  send({ id: 3, method: 'tools/call', params: { name: 'omega_batch_status', arguments: { id, waitMs: 9000 } } });
  await sleep(300);
  send({ id: 4, method: 'tools/call', params: { name: 'omega_batch_status', arguments: { id, cancel: true } } });
  for (const k of [3, 4]) { const m = await reply(k); assert.equal(m.result.isError, false, 'cancelled is not a tool error'); assert.match(m.result.content[0].text, /cancelled 1\/2/); }
  send({ id: 5, method: 'tools/call', params: { name: 'omega_batch', arguments: { steps: [{ command_line: 'exit 3' }] } } });
  assert.equal((await reply(5)).result.isError, true);
  assert.equal(msgs.filter((m) => m.method === 'notifications/progress').length, n, 'no token, no progress');
  child.kill(); ok('stdio: progress, early answer, cancelled vs failed');
  const http = await handleRequest({ id: 9, method: 'tools/call', params: { name: 'omega_batch', _meta: { progressToken: 1 }, arguments: { steps: [{ command_line: 'sleep 1; echo hi' }] } } });
  assert.match(http.result.content[0].text, /success 1\/1/); ok('a connection without notify (HTTP front) still works');
}

rmSync(dir, { recursive: true, force: true });
console.log(`UNTIL_PROGRESS_OK ${cases}`);
process.exit(0);
