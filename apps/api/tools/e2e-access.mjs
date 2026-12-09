// Uji matriks hak akses per peran: owner, operator, bukan anggota, admin Tandurai (bukan anggota =
// hanya-baca), dan admin yang juga owner farm sendiri (hak owner penuh di farm-nya).
// Jalankan: npm run test:e2e:access -w apps/api
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionDevice } from './factory-provision.mjs';
import { createMqttGateway } from './mqtt-gateway-sim.mjs';
import { startStack, step, waitFor } from './e2e-harness.mjs';

const stack = await startStack();
const { api, backend, config } = stack;
const stateDir = mkdtempSync(join(tmpdir(), 'access-sim-'));
let sim = null;
let exitCode = 0;

const OWNER = 'alice';
const OPERATOR = 'carol';
const OUTSIDER = 'bob';
const ADMIN = 'admin-ops';      // platformAdmin, bukan anggota FARM-01
const ADMIN_OWNER = 'admin-own'; // platformAdmin, owner FARM-03
const ROLES = [OWNER, OPERATOR, OUTSIDER, ADMIN, ADMIN_OWNER];
const ok = status => status >= 200 && status < 300;
const rows = [];

/** Jalankan satu request untuk tiap user dan cocokkan hasil: 'ok' (2xx) atau kode status. */
async function check(label, method, path, expect, bodyFor = () => undefined) {
  const row = { label };
  for (const user of Object.keys(expect)) {
    const res = await api(method, path, { user, body: bodyFor(user) });
    const got = ok(res.status) ? 'ok' : res.status;
    row[user] = got;
    assert.equal(got, expect[user], `${label} oleh ${user}: dapat ${res.status} ${JSON.stringify(res.body)?.slice(0, 160)}`);
    if (user === ADMIN && expect[user] === 403) assert.equal(res.body.error, 'admin_read_only', `${label}: pesan admin hanya-baca`);
  }
  rows.push(row);
}

try {
  // ═══ Siapkan data: FARM-01 (alice owner, carol operator), FARM-02 (bob), FARM-03 (admin-own)
  for (const user of ROLES) await api('GET', '/me', { user });
  assert.equal((await api('POST', '/farms', { body: { id: 'FARM-01', name: 'Farm Klien' } })).status, 201);
  const K = (await api('POST', '/farms/FARM-01/kumbungs', { body: { name: 'Kumbung 1', capacityBaglog: 500, status: 'active' } })).body.id;
  assert.equal((await api('POST', '/farms/FARM-01/members', { body: { email: 'carol@dev.local' } })).status, 201);
  assert.equal((await api('POST', '/farms', { user: OUTSIDER, body: { id: 'FARM-02', name: 'Farm Bob' } })).status, 201);
  assert.equal((await api('POST', '/farms', { user: ADMIN_OWNER, body: { id: 'FARM-03', name: 'Farm Milik Admin' } })).status, 201);

  const device = await provisionDevice(backend.pool, { model: 'TDR-GW1' });
  sim = createMqttGateway({ url: config.mqttUrl, hwUid: device.hwUid, deviceSecret: device.deviceSecret, stateDir, telemetryIntervalSec: 1, log: () => {} }).start();
  await waitFor(async () => (await api('GET', `/devices/${device.hwUid}/preview?claimCode=${device.claimCode}`)).status === 200, { label: 'registrasi perangkat' });
  const claim = await api('POST', '/gateways/claim', { body: { hwUid: device.hwUid, claimCode: device.claimCode, farmId: 'FARM-01', kumbungId: K, name: 'GW Klien' } });
  assert.equal(claim.status, 201);
  const G = claim.body.id;
  const S1 = claim.body.sensors[0].id;
  const A1 = claim.body.actuators[0].id;
  await waitFor(async () => (await api('GET', '/gateways')).body[0]?.online === true, { label: 'gateway online' });
  await waitFor(async () => Boolean((await api('GET', '/gateways')).body[0]?.sensors[0]?.lastValues), { label: 'telemetry pertama' });
  const startedAt = Date.now() - 20 * 86400000;
  const batch = await api('POST', `/kumbungs/${K}/batches`, { body: { startedAt, baglogCountInitial: 500, baglogCountActive: 490, substrateType: 'serbuk-kayu', growthStage: 'fruiting', contaminationPct: 2, status: 'active' } });
  assert.equal(batch.status, 201);
  step('data uji: farm klien + operator, farm lain, farm milik admin, gateway simulator online dengan telemetry');

  // ═══ BACA farm klien: owner, operator, admin = boleh; bukan anggota = 404
  const read = { [OWNER]: 'ok', [OPERATOR]: 'ok', [OUTSIDER]: 404, [ADMIN]: 'ok', [ADMIN_OWNER]: 'ok' };
  const day = new Date().toISOString().slice(0, 10);
  for (const [label, path] of [
    ['detail farm', '/farms/FARM-01'],
    ['daftar kumbung', '/farms/FARM-01/kumbungs'],
    ['anggota farm', '/farms/FARM-01/members'],
    ['audit farm', '/farms/FARM-01/audit'],
    ['pengaturan alert', '/farms/FARM-01/alert-settings'],
    ['gateway', `/gateways/${G}`],
    ['telemetry kumbung', `/kumbungs/${K}/telemetry`],
    ['histori sensor', `/sensors/${S1}/history`],
    ['log aktuator', `/kumbungs/${K}/actuator-log`],
    ['riwayat perintah', `/actuators/${A1}/commands`],
    ['rekap operasional', '/farms/FARM-01/recap'],
    ['laporan farm', `/farms/FARM-01/report?from=${day}&to=${day}`],
    ['jadwal laporan', '/farms/FARM-01/report-schedules'],
    ['forecast kumbung', `/kumbungs/${K}/forecast`],
  ]) await check(`GET ${label}`, 'GET', path, read);

  // Daftar lintas farm: isi sesuai hak (bukan anggota tidak melihat data farm klien).
  const listed = async (user, path, pick) => pick((await api('GET', path, { user })).body);
  for (const user of [OWNER, OPERATOR, ADMIN, ADMIN_OWNER]) {
    assert.ok(await listed(user, '/gateways', body => body.some(item => item.id === G)), `daftar gateway ${user}`);
    const sensor = await listed(user, '/gateways', body => body.find(item => item.id === G).sensors[0]);
    assert.ok(sensor.lastValues && sensor.lastTs, `nilai terakhir sensor terlihat oleh ${user}`);
    assert.ok(await listed(user, '/operations', body => JSON.stringify(body).includes(K)), `operasional ${user}`);
  }
  assert.ok(!(await listed(OUTSIDER, '/gateways', body => body.some(item => item.id === G))), 'bob tidak melihat gateway klien');
  assert.ok(!(await listed(OUTSIDER, '/operations', body => JSON.stringify(body).includes(K))), 'bob tidak melihat operasional klien');

  // Peran di /me: owner/operator asli, admin = 'admin' di farm klien dan 'owner' di farm sendiri.
  const roleIn = async (user, farmId) => (await api('GET', '/me', { user })).body.farms.find(item => item.id === farmId)?.role || null;
  assert.equal(await roleIn(OWNER, 'FARM-01'), 'owner');
  assert.equal(await roleIn(OPERATOR, 'FARM-01'), 'operator');
  assert.equal(await roleIn(OUTSIDER, 'FARM-01'), null);
  assert.equal(await roleIn(ADMIN, 'FARM-01'), 'admin');
  assert.equal(await roleIn(ADMIN_OWNER, 'FARM-01'), 'admin');
  assert.equal(await roleIn(ADMIN_OWNER, 'FARM-03'), 'owner');
  step('baca: owner, operator, dan admin melihat seluruh data farm klien (termasuk nilai sensor terakhir); bukan anggota 404');

  // ═══ TULIS farm klien
  const opWrite = { [OWNER]: 'ok', [OPERATOR]: 'ok', [OUTSIDER]: 404, [ADMIN]: 403, [ADMIN_OWNER]: 403 };
  const ownerWrite = { [OWNER]: 'ok', [OPERATOR]: 403, [OUTSIDER]: 404, [ADMIN]: 403, [ADMIN_OWNER]: 403 };
  await check('catat kegiatan', 'POST', `/kumbungs/${K}/activities`, opWrite, () => ({ type: 'care', items: ['cleaning'] }));
  await check('catat panen', 'POST', `/kumbungs/${K}/harvests`, opWrite, () => ({ batchId: batch.body.id, harvestedAt: Date.now() - 3600000, weightKg: 1.5, grade: 'A', gradeAPct: 90 }));
  await check('minta forecast', 'POST', `/kumbungs/${K}/forecast-requests`, opWrite, () => ({ batchId: batch.body.id }));
  await check('perintah aktuator', 'POST', `/actuators/${A1}/commands`, opWrite, () => ({ action: 'on', durationSec: 2 }));
  await check('jadwal/aturan aktuator', 'PUT', `/actuators/${A1}/config`, opWrite, () => ({ mode: 'manual', schedules: [], rules: [] }));
  await check('ubah farm', 'PATCH', '/farms/FARM-01', ownerWrite, user => ({ location: `Sidoarjo (${user})` }));
  await check('tambah kumbung', 'POST', '/farms/FARM-01/kumbungs', ownerWrite, user => ({ name: `K ${user}`, capacityBaglog: 10, status: 'active' }));
  await check('profil panen', 'PUT', `/kumbungs/${K}/harvest-profile`, ownerWrite, () => ({ mushroomType: 'Tiram', fruitingStartDate: '2026-10-01', standardDays: 14 }));
  await check('pengaturan alert', 'PUT', '/farms/FARM-01/alert-settings', ownerWrite, () => ({}));
  await check('ganti nama gateway', 'PATCH', `/gateways/${G}`, ownerWrite, user => ({ name: `GW ${user}` }));
  await check('jadwal laporan', 'POST', '/farms/FARM-01/report-schedules', ownerWrite, () => ({ name: 'Mingguan', frequency: 'weekly', sections: ['parameters'], enabled: false }));
  await check('tambah anggota', 'POST', '/farms/FARM-01/members', { [OPERATOR]: 403, [OUTSIDER]: 404, [ADMIN]: 403, [ADMIN_OWNER]: 403 }, () => ({ email: 'bob@dev.local' }));
  step('tulis farm klien: owner semua, operator hanya aksi operator, admin selalu 403 (hanya-baca), bukan anggota 404');

  // ═══ Admin di farm miliknya sendiri: hak owner penuh
  const self = { [ADMIN_OWNER]: 'ok' };
  await check('admin-owner ubah farm sendiri', 'PATCH', '/farms/FARM-03', self, () => ({ location: 'Malang' }));
  await check('admin-owner tambah kumbung sendiri', 'POST', '/farms/FARM-03/kumbungs', self, () => ({ name: 'Kumbung Admin', capacityBaglog: 20, status: 'active' }));
  const K3 = (await api('GET', '/farms/FARM-03/kumbungs', { user: ADMIN_OWNER })).body[0].id;
  await check('admin-owner catat kegiatan sendiri', 'POST', `/kumbungs/${K3}/activities`, self, () => ({ type: 'care', items: ['misting'] }));
  await check('admin-owner atur alert sendiri', 'PUT', '/farms/FARM-03/alert-settings', self, () => ({}));
  step('admin yang juga owner tetap punya hak owner penuh di farm miliknya');

  // ═══ Owner & operator tetap normal setelah semua percobaan admin
  assert.equal((await api('GET', '/farms/FARM-01')).body.role, 'owner');
  assert.equal((await api('GET', '/farms/FARM-01', { user: OPERATOR })).body.role, 'operator');
  assert.notEqual((await api('GET', '/farms/FARM-01')).body.location, 'Diubah admin');
  const members = (await api('GET', '/farms/FARM-01/members')).body.map(item => [item.uid, item.role]);
  assert.deepEqual(members.sort(), [[OWNER, 'owner'], [OPERATOR, 'operator']].sort(), 'anggota tidak berubah oleh admin');
  const toggle = await api('POST', `/actuators/${A1}/commands`, { body: { action: 'off' } });
  assert.ok(ok(toggle.status), 'owner tetap bisa mengontrol aktuator');
  step('owner & operator tetap mengakses dan mengontrol farm-nya; data tidak berubah oleh admin');

  console.log('\nMatriks hak akses (ok = diizinkan):');
  console.table(rows);
  console.log('\nSemua skenario hak akses lulus.');
} catch (error) {
  exitCode = 1;
  console.error('✖', error.message);
  if (rows.length) console.table(rows);
} finally {
  sim?.stop?.();
  await stack.close?.();
  rmSync(stateDir, { recursive: true, force: true });
  process.exit(exitCode);
}
