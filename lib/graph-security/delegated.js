'use strict';

// This connector returns incident data and account metadata, never tokens.
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { PublicClientApplication } = require('@azure/msal-node');
const { PersistenceCreator, PersistenceCachePlugin, DataProtectionScope } = require('@azure/msal-node-extensions');

const INCIDENT_SCOPE = 'https://graph.microsoft.com/SecurityIncident.Read.All';
const GRAPH_ORIGIN = 'https://graph.microsoft.com';
const INCIDENT_PATH = '/v1.0/security/incidents';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class ConnectorError extends Error {}

function validateConfig(config) {
  if (!GUID.test(config.tenantId || '') || !GUID.test(config.clientId || '')) {
    throw new Error('Provide tenant and public client application IDs as GUIDs using --tenant and --client, or SECOPS_GRAPH_TENANT_ID and SECOPS_GRAPH_CLIENT_ID.');
  }
}

async function createApplication(config) {
  validateConfig(config);
  const key = crypto.createHash('sha256').update(`${config.tenantId.toLowerCase()}:${config.clientId.toLowerCase()}`).digest('hex');
  const persistence = await PersistenceCreator.createPersistence({
    cachePath: path.join(os.homedir(), '.secops-squad', 'graph-cache', key, 'cache'),
    dataProtectionScope: DataProtectionScope.CurrentUser,
    serviceName: 'secops-squad-graph',
    accountName: key,
    usePlaintextFileOnLinux: false,
  });
  return new PublicClientApplication({
    auth: { clientId: config.clientId, authority: `https://login.microsoftonline.com/${config.tenantId}` },
    cache: { cachePlugin: new PersistenceCachePlugin(persistence) },
  });
}

function openBrowser(url) {
  const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    child.once('error', () => reject(new Error('Could not open the system browser.')));
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Could not open the system browser.')));
  });
}

function authFailure(error) {
  const code = String(error.errorCode || error.code || '').toLowerCase();
  if (/interaction_required|consent_required|login_required|no_tokens_found|invalid_grant/.test(code)) {
    return 'Sign-in or consent is required. Run connect in a terminal; an administrator may need to grant consent. Conditional Access may require interactive sign-in.';
  }
  if (/access_denied|unauthorized_client|invalid_scope/.test(code)) {
    return 'Sign-in was denied or the application lacks delegated permission or admin consent. Check tenant consent and Conditional Access policies.';
  }
  return `Authentication or secure cache failed${/^[a-z0-9_]+$/.test(code) ? ` (${code})` : ''}. Check the app registration, secure OS credential store, network, and tenant policy.`;
}

function selectAccount(accounts, config) {
  const matches = accounts.filter((account) =>
    String(account.tenantId || '').toLowerCase() === config.tenantId.toLowerCase() &&
    (!config.account || String(account.username || '').toLowerCase() === config.account.toLowerCase()));
  if (matches.length > 1) throw new ConnectorError('Multiple accounts match this tenant. Select one with --account <username>.');
  return matches[0];
}

function inspectResult(result, config) {
  if (!result || !result.accessToken || !result.account || !result.account.username ||
      String(result.tenantId || '').toLowerCase() !== config.tenantId.toLowerCase()) {
    throw new ConnectorError('Authentication did not return an account and token for the requested tenant.');
  }
  if (config.account && String(result.account.username || '').toLowerCase() !== config.account.toLowerCase()) {
    throw new ConnectorError('The signed-in account does not match --account.');
  }
  const scopes = result.scopes || [];
  if (!scopes.some((scope) => scope.toLowerCase() === 'securityincident.read.all' || scope.toLowerCase() === INCIDENT_SCOPE.toLowerCase())) {
    throw new ConnectorError('The token response does not include SecurityIncident.Read.All. Check delegated permission and consent.');
  }
  return { tenantId: result.tenantId, account: result.account.username, scopes };
}

async function authenticate(app, config, interactive) {
  const account = selectAccount(await app.getAllAccounts(), config);
  let result;
  if (account && !(interactive && config.reauthenticate)) {
    try {
      result = await app.acquireTokenSilent({ account, scopes: [INCIDENT_SCOPE] });
    } catch (error) {
      if (!interactive || !/interaction_required|consent_required|login_required|no_tokens_found|invalid_grant/i.test(String(error.errorCode || ''))) throw error;
    }
  }
  if (!result && interactive) {
    if (config.deviceCode) {
      result = await app.acquireTokenByDeviceCode({
        scopes: [INCIDENT_SCOPE],
        deviceCodeCallback: (response) => console.error(response.message),
      });
    } else {
      result = await app.acquireTokenInteractive({
        scopes: [INCIDENT_SCOPE],
        openBrowser,
        ...(config.account ? { loginHint: config.account } : {}),
      });
    }
  }
  if (!result) throw new ConnectorError('No matching signed-in account. Run connect in a terminal first.');
  return { result, metadata: inspectResult(result, config) };
}

function validateNextLink(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Graph returned an invalid pagination link.'); }
  if (url.origin !== GRAPH_ORIGIN || url.pathname !== INCIDENT_PATH || url.username || url.password || url.hash) {
    throw new Error('Graph returned an untrusted pagination link; no token was sent.');
  }
  return url.href;
}

async function readIncidents(token, { probe = false, fetchImpl = fetch } = {}) {
  const url = new URL(GRAPH_ORIGIN + INCIDENT_PATH);
  url.searchParams.set('$top', probe ? '1' : '100');
  if (!probe) url.searchParams.set('$filter', "status eq 'active' or status eq 'inProgress'");
  let next = url.href;
  const seen = new Set();
  const incidents = [];
  while (next) {
    next = validateNextLink(next);
    if (seen.has(next) || seen.size >= 1000) throw new Error('Incident pagination loop or page limit reached.');
    seen.add(next);
    let response;
    try {
      response = await fetchImpl(next, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        redirect: 'manual',
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new Error('Graph incident request failed due to a network error.');
    }
    if (!response.ok) {
      if (response.status === 401) throw new Error('Graph returned 401. The session may have expired or Conditional Access may require a claims challenge; sign in interactively and check tenant policy.');
      if (response.status === 403) throw new Error('Graph returned 403. Check SecurityIncident.Read.All, admin consent, the operator role and Conditional Access.');
      throw new Error(`Graph incident request failed (HTTP ${response.status}).`);
    }
    let body;
    try { body = await response.json(); } catch { throw new Error('Graph returned an invalid incident collection.'); }
    if (!body || !Array.isArray(body.value)) throw new Error('Graph returned an invalid incident collection.');
    incidents.push(...body.value);
    next = probe ? null : body['@odata.nextLink'];
  }
  return incidents;
}

async function runOperation(config, operation, dependencies = {}) {
  validateConfig(config);
  let app;
  try {
    app = await (dependencies.createApplication || createApplication)(config);
  } catch (error) {
    // Do not expose cache or authentication errors that may contain credentials.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`Secure cache initialization failed. ${authFailure(error)}`);
  }
  let session;
  try {
    session = await authenticate(app, config, operation === 'connect');
  } catch (error) {
    if (error instanceof ConnectorError) throw error;
    // eslint-disable-next-line preserve-caught-error
    throw new Error(authFailure(error));
  }
  if (operation === 'connect') return session.metadata;
  const incidents = await readIncidents(session.result.accessToken, {
    probe: operation === 'doctor',
    fetchImpl: dependencies.fetchImpl || fetch,
  });
  return operation === 'doctor' ? { ...session.metadata, incidentRead: 'ok' } : incidents;
}

module.exports = { runOperation, readIncidents, validateNextLink, selectAccount, inspectResult, authFailure };
