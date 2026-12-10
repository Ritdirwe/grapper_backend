const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');

/**
 * Back-office HTTP regression (Task 32).
 *
 * Against a disposable/local isolated backend only — never production data.
 * Read-mostly by design: staff logins, permission-matrix GETs, and one
 * execute probe against a nonexistent operation (must not execute).
 *
 * Usage:
 *   API_BASE_URL=http://127.0.0.1:3001 STAFF_ADMIN_PASSWORD=... node scripts/api-backoffice-regression.js
 *   node scripts/api-backoffice-regression.js --start   (boots pnpm start:dev on BACKOFFICE_REGRESSION_PORT, default 3123)
 *
 * Optional role actors (skipped with a note when unset):
 *   STAFF_SUPPORT_EMAIL/PASSWORD, STAFF_FINANCE_EMAIL/PASSWORD, STAFF_MODERATOR_EMAIL/PASSWORD
 * Business actor defaults follow api-security-regression.js (USER_* env overrides).
 */
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE_URL = process.env.API_BASE_URL || 'http://127.0.0.1:3123';
const START_PORT = process.env.BACKOFFICE_REGRESSION_PORT || '3123';
const REQUEST_TIMEOUT_MS = 15000;
const START_TIMEOUT_MS = 120000;
const START = process.argv.includes('--start');

const CREDS = {
  staffOwner: {
    email: process.env.STAFF_ADMIN_EMAIL || 'admin@grapper.com',
    password: process.env.STAFF_ADMIN_PASSWORD || 'password123',
  },
  support: envActor('STAFF_SUPPORT'),
  finance: envActor('STAFF_FINANCE'),
  moderator: envActor('STAFF_MODERATOR'),
  businessUser: {
    email: process.env.USER_EMAIL || 'john@example.com',
    password: process.env.USER_PASSWORD || 'password123',
  },
};

function envActor(prefix) {
  const email = process.env[`${prefix}_EMAIL`];
  const password = process.env[`${prefix}_PASSWORD`];
  return email && password ? { email, password } : null;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function requestWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers || {}) },
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function httpRequest(baseUrl, method, route, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const response = await requestWithTimeout(`${baseUrl}${route}`, {
    method,
    headers,
    body: options.json === undefined ? undefined : JSON.stringify(options.json),
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : undefined; } catch (_) { json = undefined; }
  return { status: response.status, ok: response.ok, text, json };
}

function startServer(port) {
  const child = spawn('pnpm', ['start:dev'], {
    cwd: ROOT, detached: true,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stdout.write(`[backoffice-regression] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[backoffice-regression] ${chunk}`));
  return child;
}

function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { child.kill('SIGTERM'); }
}

async function waitUntilReady(baseUrl, timeoutMs = START_TIMEOUT_MS) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await requestWithTimeout(`${baseUrl}/api/docs-json`, { method: 'GET' }, 2500);
      if (response.ok) return;
    } catch (_) {}
    await sleep(1000);
  }
  throw new Error(`API did not become ready at ${baseUrl} within ${timeoutMs}ms`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function extractToken(payload) {
  return payload?.accessToken || payload?.data?.accessToken || payload?.result?.accessToken || null;
}

async function staffLogin(baseUrl, creds) {
  const response = await httpRequest(baseUrl, 'POST', '/api/admin/auth/login', {
    json: { email: creds.email, password: creds.password },
  });
  assert(response.status === 200, `staff login failed for ${creds.email}: ${response.status}`);
  const token = extractToken(response.json);
  assert(token, `missing staff token for ${creds.email}`);
  return token;
}

async function businessLogin(baseUrl, creds) {
  const response = await httpRequest(baseUrl, 'POST', '/api/auth/login', {
    json: { email: creds.email, password: creds.password },
  });
  assert(response.status === 200, `business login failed for ${creds.email}: ${response.status}`);
  const token = extractToken(response.json);
  assert(token, `missing business token for ${creds.email}`);
  return token;
}

const PROTECTED_GETS = [
  '/api/admin/finance/summary',
  '/api/admin/finance/transactions',
  '/api/admin/ads',
  '/api/admin/settings/general',
  '/api/admin/dashboard/operations',
  '/api/admin/exports',
  '/api/admin/incidents',
  '/api/admin/integrations/events',
  '/api/moderation/penalty-settings',
];

async function runSuite(baseUrl) {
  const report = [];
  const push = (name, ok, detail = '') => {
    report.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const check = async (name, fn) => {
    try {
      const detail = await fn();
      push(name, true, detail || '');
    } catch (error) {
      push(name, false, error.message);
    }
  };

  // 1. Unauthenticated matrix
  for (const route of PROTECTED_GETS) {
    await check(`unauthenticated ${route} is refused`, async () => {
      const res = await httpRequest(baseUrl, 'GET', route);
      assert(res.status === 401 || res.status === 403, `expected 401/403, got ${res.status}`);
    });
  }

  // 2. Business token cannot enter the back office
  let businessToken = null;
  try {
    businessToken = await businessLogin(baseUrl, CREDS.businessUser);
  } catch (error) {
    push('business actor login (prerequisite)', false, error.message);
  }
  if (businessToken) {
    for (const route of PROTECTED_GETS.slice(0, 4)) {
      await check(`business token refused on ${route}`, async () => {
        const res = await httpRequest(baseUrl, 'GET', route, { token: businessToken });
        assert(res.status === 401 || res.status === 403, `expected refusal, got ${res.status}`);
      });
    }
  }

  // 3. Staff owner matrix
  const ownerToken = await staffLogin(baseUrl, CREDS.staffOwner);
  await check('staff owner /admin/me lists bounded permissions', async () => {
    const res = await httpRequest(baseUrl, 'GET', '/api/admin/me', { token: ownerToken });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const perms = res.json?.permissions || res.json?.data?.permissions || [];
    assert(Array.isArray(perms) && perms.includes('ops.admin.ads.read'), 'owner should hold ads read');
    assert(Array.isArray(perms) && perms.includes('ops.admin.settings.update'), 'owner should hold settings update');
  });

  await check('finance summary is currency-partitioned', async () => {
    const res = await httpRequest(baseUrl, 'GET', '/api/admin/finance/summary', { token: ownerToken });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const rows = Array.isArray(res.json) ? res.json : res.json?.data;
    assert(Array.isArray(rows), 'summary should be an array of currency rows');
    for (const row of rows) {
      assert(typeof row.currency === 'string' && 'captured' in row && 'pending' in row, 'row shape');
    }
  });

  await check('dashboard operations returns queues array', async () => {
    const res = await httpRequest(baseUrl, 'GET', '/api/admin/dashboard/operations', { token: ownerToken });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(Array.isArray(res.json?.queues), 'queues array expected');
  });

  await check('general settings expose only allowlisted keys', async () => {
    const res = await httpRequest(baseUrl, 'GET', '/api/admin/settings/general', { token: ownerToken });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const allowed = new Set(['ads.review_required', 'support.first_response_sla_hours', 'platform.default_currency']);
    const entries = Array.isArray(res.json) ? res.json : res.json?.data;
    assert(Array.isArray(entries), 'entries array expected');
    for (const entry of entries) assert(allowed.has(entry.key), `unexpected setting key ${entry.key}`);
  });

  await check('penalty settings carry a version', async () => {
    const res = await httpRequest(baseUrl, 'GET', '/api/moderation/penalty-settings', { token: ownerToken });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    assert(Number.isInteger(res.json?.version), 'penalty version expected');
  });

  await check('ads/incidents/integrations/exports reads succeed for owner', async () => {
    for (const route of ['/api/admin/ads?page=1&limit=2', '/api/admin/incidents', '/api/admin/integrations/events', '/api/admin/exports']) {
      const res = await httpRequest(baseUrl, 'GET', route, { token: ownerToken });
      assert(res.status === 200, `${route} expected 200, got ${res.status}`);
    }
  });

  // 4. Financial gate: executing a nonexistent operation must never succeed.
  await check('finance execute probe never executes', async () => {
    const res = await httpRequest(baseUrl, 'POST', `/api/admin/finance/operations/${randomUUID()}/execute`, {
      token: ownerToken, json: {},
    });
    assert(res.status === 404 || res.status === 503 || res.status === 409,
      `expected refusal (404/503/409), got ${res.status}`);
    return `status ${res.status}`;
  });

  // 5. Optional role actors: capability filtering on the dashboard.
  for (const [role, creds] of Object.entries({ support: CREDS.support, finance: CREDS.finance, moderator: CREDS.moderator })) {
    if (!creds) {
      push(`${role} actor capability check`, true, 'skipped (env credentials not set)');
      continue;
    }
    await check(`${role} actor dashboard filtering`, async () => {
      const token = await staffLogin(baseUrl, creds);
      const res = await httpRequest(baseUrl, 'GET', '/api/admin/dashboard/operations', { token });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      const body = JSON.stringify(res.json ?? {});
      if (role === 'support') assert(!body.includes('finance_exceptions'), 'support must not infer finance counts');
      if (role === 'finance') assert(!body.includes('"support"'), 'finance must not receive the support queue');
      if (role === 'moderator') assert(!body.includes('finance_exceptions'), 'moderator must not infer finance counts');
    });
  }

  const failures = report.filter((r) => !r.ok);
  console.log(`\n${report.length - failures.length}/${report.length} checks passed`);
  return failures.length === 0;
}

async function main() {
  let child = null;
  const baseUrl = START ? `http://127.0.0.1:${START_PORT}` : DEFAULT_BASE_URL;
  try {
    if (START) {
      child = startServer(START_PORT);
      await waitUntilReady(baseUrl);
    }
    const ok = await runSuite(baseUrl);
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    console.error('backoffice regression failed:', error.message);
    process.exitCode = 1;
  } finally {
    stopServer(child);
  }
}

main();
