import { it, expect } from 'vitest';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Diagnostics } from '../src/diagnostics.ts';
import { listDiagnostics, readDiagnostics, sanitizeSnapshot } from '../scripts/diagnostics-client.mjs';

const fake = () => ({
  runtime: { generation: 1, visible: true, suspended: false },
  renderer: { mood: 'idle', hidden: false, hour: 12,
    queues: { pendingInteractions: 0, composerSessions: 0, chatTimers: 0, snoozing: 0, shownResults: 0, acknowledgedResults: 0 },
    heapBytes: 1, nodes: 1 },
});
const build = { schema: 1, commit: 'a'.repeat(40), dirty: false, productDigest: 'b'.repeat(64) };
async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-diagnostics-'));
  const registry = join(root, 'registry');
  let reads = 0;
  const api = new Diagnostics({ registry, profile: root, version: '0.4.10', build, read: async () => { reads++; return fake(); } });
  try { await run({ api, registry, root, reads: () => reads }); }
  finally { await api.close(); await rm(root, { recursive: true, force: true }); }
}
function rawRead(endpoint, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: endpoint.socketPath, path: '/snapshot', headers: { Authorization: 'Bearer ' + endpoint.token }, ...options }, response => { response.resume(); response.once('end', () => resolve(response.statusCode)); });
    req.once('error', reject); req.end();
  });
}
it('publishes no endpoint by default, authenticates read-only access and withdraws on disable', async () => fixture(async f => {
  expect(await listDiagnostics(f.registry)).toEqual([]);
  expect(f.reads()).toBe(0);
  await f.api.configure(true);
  const [endpoint] = await listDiagnostics(f.registry);
  expect(await rawRead(endpoint, { method: 'POST' })).toBe(405);
  expect(await rawRead(endpoint, { headers: { Authorization: 'Bearer wrong' } })).toBe(403);
  expect(await rawRead(endpoint, { headers: { Authorization: 'Bearer ' + endpoint.token, Origin: 'null' } })).toBe(403);
  expect(f.reads()).toBe(0);
  expect((await readDiagnostics(endpoint)).value.renderer.mood).toBe('idle');
  expect(f.reads()).toBe(1);
  if (process.platform !== 'win32') {
    expect((await stat(f.registry)).mode & 0o077).toBe(0);
    expect((await stat(endpoint.socketPath)).mode & 0o077).toBe(0);
  }
  await f.api.configure(false);
  expect(await listDiagnostics(f.registry)).toEqual([]);
  await expect(readDiagnostics(endpoint, 50)).rejects.toThrow();
}));
it('collapses rapid toggles to the latest intent and changes sessions without retaining old descriptors', async () => fixture(async f => {
  await Promise.all([f.api.configure(true), f.api.configure(false), f.api.configure(true)]);
  const [before] = await listDiagnostics(f.registry);
  expect((await readdir(f.registry)).length).toBe(1);
  await f.api.configure(false); await f.api.configure(true);
  const [after] = await listDiagnostics(f.registry);
  expect(after.instance).toBe(before.instance); expect(after.session).not.toBe(before.session);
  expect((await readdir(f.registry)).length).toBe(1);
}));
it('drops unrecognized text and credentials and rejects a wrong runtime identity', async () => fixture(async f => {
  await f.api.configure(true); const [endpoint] = await listDiagnostics(f.registry);
  const snapshot = await readDiagnostics(endpoint);
  snapshot.value.chat = 'private message'; snapshot.value.renderer.text = 'private draft'; snapshot.token = endpoint.token;
  const clean = sanitizeSnapshot(snapshot, endpoint);
  expect(clean.value.renderer).toEqual({ mood: 'idle', hidden: false, hour: 12,
    queues: { pendingInteractions: 0, composerSessions: 0, chatTimers: 0, snoozing: 0, shownResults: 0, acknowledgedResults: 0 }, heapBytes: 1, nodes: 1 });
  expect(JSON.stringify(clean)).not.toContain('private');
  expect(() => sanitizeSnapshot({ ...snapshot, value: { runtime: snapshot.value.runtime } }, endpoint)).toThrow('Invalid renderer diagnostics');
  snapshot.value.renderer.mood = 'Private!';
  expect(() => sanitizeSnapshot(snapshot, endpoint)).toThrow('renderer');
  snapshot.value.renderer.mood = 'idle'; snapshot.value.renderer.queues.pendingInteractions = -1;
  expect(() => sanitizeSnapshot(snapshot, endpoint)).toThrow('number');
  expect(JSON.stringify(clean)).not.toContain(endpoint.token);
  expect(() => sanitizeSnapshot({ ...snapshot, session: '0'.repeat(32) }, endpoint)).toThrow('identity');
}));
it('keeps only fixed lifecycle state and counters, including events between reads', async () => fixture(async f => {
  await f.api.configure(true); const [endpoint] = await listDiagnostics(f.registry);
  const snapshot = await readDiagnostics(endpoint);
  snapshot.value.runtime = { ...snapshot.value.runtime, screenLocked: true, systemAsleep: false, lockStateKnown: true,
    lifecycle: { locks: 2, unlocks: 1, suspends: 1, resumes: 1, text: 'private' } };
  expect(sanitizeSnapshot(snapshot, endpoint).value.runtime).toEqual({ generation: 1, visible: true, suspended: false,
    screenLocked: true, systemAsleep: false, lockStateKnown: true, lifecycle: { locks: 2, unlocks: 1, suspends: 1, resumes: 1 } });
  snapshot.value.runtime.screenLocked = 'private';
  expect(() => sanitizeSnapshot(snapshot, endpoint)).toThrow('lifecycle');
  snapshot.value.runtime.screenLocked = true; snapshot.value.runtime.lifecycle.resumes = -1;
  expect(() => sanitizeSnapshot(snapshot, endpoint)).toThrow('number');
}));
it.skipIf(process.platform === 'win32')('honors a wall deadline even while the diagnostic endpoint is unavailable', async () => fixture(async f => {
  const output = join(f.root, 'deadline');
  const deadline = new Date(Date.now() + 1500).toISOString();
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/sample-companion.mjs', import.meta.url)),
    '--registry', f.registry, '--output', output, '--seconds', '600', '--interval', '1', '--until', deadline], { timeout: 10000 });
  const summary = JSON.parse(await readFile(join(output, 'summary.json'), 'utf8'));
  expect(summary).toMatchObject({ reason: 'deadline', status: 'recorded', samples: 0, fullTwoHourObservation: false });
  expect(Date.parse(summary.endedAt)).toBeGreaterThanOrEqual(Date.parse(deadline));
  const metadata = JSON.parse(await readFile(join(output, 'metadata.json'), 'utf8'));
  expect(metadata.wallDeadline).toBe(deadline);
}), 15000);
it.skipIf(process.platform === 'win32')('a calendar deadline never grants continuous-resource acceptance', async () => fixture(async f => {
  await f.api.configure(true);
  const output = join(f.root, 'live-deadline');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/sample-companion.mjs', import.meta.url)),
    '--registry', f.registry, '--output', output, '--seconds', '7200', '--interval', '1', '--window', '1800',
    '--until', new Date(Date.now() + 2500).toISOString()], { timeout: 10000 });
  const summary = JSON.parse(await readFile(join(output, 'summary.json'), 'utf8'));
  expect(summary).toMatchObject({ reason: 'deadline', status: 'recorded', fullTwoHourObservation: false });
  expect(summary.samples).toBeGreaterThan(0);
}), 15000);
