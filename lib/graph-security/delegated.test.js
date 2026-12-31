'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runOperation, readIncidents } = require('./delegated');
const legacyAuth = require('./auth');

const config = {
  tenantId: '11111111-1111-1111-1111-111111111111',
  clientId: '22222222-2222-2222-2222-222222222222',
};
const account = { username: 'operator@example.test', tenantId: config.tenantId };
const token = 'secret-token-never-output';
const session = { accessToken: token, account, tenantId: config.tenantId, scopes: ['SecurityIncident.Read.All'] };
const response = (value, nextLink) => ({
  ok: true, status: 200,
  json: async () => ({ value, ...(nextLink ? { '@odata.nextLink': nextLink } : {}) }),
});
const app = (overrides = {}) => ({
  getAllAccounts: async () => [account],
  acquireTokenSilent: async () => session,
  ...overrides,
});
const deps = (application, fetchImpl) => ({ createApplication: async () => application, fetchImpl });

test('doctor silently verifies the account, delegated scope and a real incident request without exposing tokens', async () => {
  let request;
  const result = await runOperation(config, 'doctor', deps(app(), async (url, options) => {
    request = { url, options };
    return response([]);
  }));
  assert.equal(result.account, account.username);
  assert.equal(result.tenantId, config.tenantId);
  assert.equal(result.incidentRead, 'ok');
  assert.equal(new URL(request.url).searchParams.get('$top'), '1');
  assert.equal(request.options.headers.Authorization, `Bearer ${token}`);
  assert.equal(request.options.redirect, 'manual');
  assert.ok(!JSON.stringify(result).includes(token));
});

test('rejects wrong tenants, ambiguous accounts and missing delegated scope', async () => {
  await assert.rejects(runOperation(config, 'doctor', deps(app({
    getAllAccounts: async () => [{ ...account, tenantId: '33333333-3333-3333-3333-333333333333' }],
  }))), /No matching signed-in account/);
  await assert.rejects(runOperation(config, 'doctor', deps(app({
    getAllAccounts: async () => [account, { ...account, username: 'other@example.test' }],
  }))), /Multiple accounts/);
  await assert.rejects(runOperation(config, 'doctor', deps(app({
    acquireTokenSilent: async () => ({ ...session, tenantId: '33333333-3333-3333-3333-333333333333' }),
  }))), /requested tenant/);
  await assert.rejects(runOperation(config, 'doctor', deps(app({
    acquireTokenSilent: async () => ({ ...session, scopes: ['User.Read'] }),
  }))), /does not include/);
});

test('consent and Conditional Access failures do not expose authentication errors', async () => {
  const error = Object.assign(new Error(token), { errorCode: 'interaction_required' });
  await assert.rejects(runOperation(config, 'doctor', deps(app({
    acquireTokenSilent: async () => { throw error; },
  }))), (err) => /consent|Conditional Access/.test(err.message) && !err.message.includes(token));
  await assert.rejects(readIncidents(token, { fetchImpl: async () => ({ ok: false, status: 403 }) }), /consent.*role.*Conditional Access/);
  await assert.rejects(readIncidents(token, { fetchImpl: async () => ({ ok: false, status: 401 }) }), /claims challenge/);
  await assert.rejects(readIncidents(token, { fetchImpl: async () => { throw new Error(token); } }), (err) => !err.message.includes(token));
});

test('connect reuses an existing scoped session and device sign-in is explicit', async () => {
  let deviceCalls = 0;
  const application = app({
    acquireTokenByDeviceCode: async (request) => {
      deviceCalls++;
      assert.deepEqual(request.scopes, ['https://graph.microsoft.com/SecurityIncident.Read.All']);
      return session;
    },
  });
  const first = await runOperation(config, 'connect', deps(application));
  assert.equal(first.account, account.username);
  assert.equal(deviceCalls, 0);
  const second = await runOperation({ ...config, deviceCode: true, reauthenticate: true }, 'connect', deps(application));
  assert.equal(deviceCalls, 1);
  assert.ok(!JSON.stringify(second).includes(token));
});

test('legacy device sign-in requests only task-specific scopes', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push(new URLSearchParams(options.body).get('scope'));
    return { ok: false, status: 400, json: async () => ({ error_description: 'stop' }) };
  };
  try {
    await legacyAuth.getTokenDeviceCode('tenant', 'client');
    await legacyAuth.getTokenDeviceCode('tenant', 'client', ['https://graph.microsoft.com/User.Read']);
    assert.deepEqual(requests, [
      'https://graph.microsoft.com/SecurityIncident.Read.All offline_access',
      'https://graph.microsoft.com/User.Read offline_access',
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    legacyAuth.clearTokenCache();
  }
});

test('incident triage follows trusted pages and includes active and in-progress incidents', async () => {
  const calls = [];
  const next = 'https://graph.microsoft.com/v1.0/security/incidents?$skiptoken=second';
  const result = await readIncidents(token, { fetchImpl: async (url) => {
    calls.push(url);
    return calls.length === 1 ? response([{ status: 'active' }], next) : response([{ status: 'inProgress' }]);
  } });
  assert.deepEqual(result.map((incident) => incident.status), ['active', 'inProgress']);
  assert.match(new URL(calls[0]).searchParams.get('$filter'), /active.*inProgress/);
  assert.equal(calls.length, 2);
});

test('never sends tokens to untrusted or repeating pagination links', async () => {
  let calls = 0;
  await assert.rejects(readIncidents(token, { fetchImpl: async () => {
    calls++;
    return response([], 'https://attacker.example/v1.0/security/incidents');
  } }), /untrusted pagination/);
  assert.equal(calls, 1);
  const next = 'https://graph.microsoft.com/v1.0/security/incidents?$skiptoken=repeat';
  await assert.rejects(readIncidents(token, { fetchImpl: async () => response([], next) }), /pagination loop/);
});

test('Windows MSAL cache plugin persists encrypted data across processes', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secops-cache-test-'));
  const cachePath = path.join(dir, 'cache');
  const script = `
    const { PersistenceCreator, PersistenceCachePlugin, DataProtectionScope } = require('@azure/msal-node-extensions');
    (async () => {
      const store = await PersistenceCreator.createPersistence({
        cachePath: process.argv[1], dataProtectionScope: DataProtectionScope.CurrentUser,
        serviceName: 'secops-test', accountName: 'secops-test', usePlaintextFileOnLinux: false
      });
      const plugin = new PersistenceCachePlugin(store);
      let data = process.argv[3] || '';
      const context = {
        cacheHasChanged: process.argv[2] === 'write',
        tokenCache: { serialize: () => data, deserialize: value => { data = value; } }
      };
      await plugin.beforeCacheAccess(context);
      if (context.cacheHasChanged) data = process.argv[3];
      await plugin.afterCacheAccess(context);
      if (process.argv[2] === 'read') process.stdout.write(data);
    })().catch(() => process.exit(1));
  `;
  try {
    execFileSync(process.execPath, ['-e', script, cachePath, 'write', token], { cwd: process.cwd() });
    assert.ok(!fs.readFileSync(cachePath).includes(token));
    assert.equal(execFileSync(process.execPath, ['-e', script, cachePath, 'read'], { cwd: process.cwd(), encoding: 'utf8' }), token);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
