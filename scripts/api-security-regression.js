const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE_URL = process.env.API_BASE_URL || 'http://127.0.0.1:3122';
const START_PORT = process.env.API_SECURITY_PORT || '3122';
const REQUEST_TIMEOUT_MS = 15000;
const START_TIMEOUT_MS = 120000;

const DEFAULT_CREDENTIALS = {
  admin: { email: process.env.ADMIN_EMAIL || 'admin@grapper.com', password: process.env.ADMIN_PASSWORD || 'password123' },
  provider: { email: process.env.PROVIDER_EMAIL || 'sarah@grapper.com', password: process.env.PROVIDER_PASSWORD || 'password123' },
  user: { email: process.env.USER_EMAIL || 'john@example.com', password: process.env.USER_PASSWORD || 'password123' },
};

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function requestWithTimeout(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(init.headers || {}) } });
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
  const child = spawn('pnpm', ['start:dev'], { cwd: ROOT, detached: true, env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (chunk) => process.stdout.write(`[api-security] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[api-security] ${chunk}`));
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

async function login(baseUrl, email, password) {
  const response = await httpRequest(baseUrl, 'POST', '/api/auth/login', { json: { email, password } });
  assert(response.status === 200, `login failed for ${email}: ${response.status}`);
  const token = extractToken(response.json);
  const user = response.json?.user || response.json?.data?.user || response.json?.result?.user;
  assert(token, `missing token for ${email}`);
  return { token, user };
}

async function runSuite(baseUrl) {
  const report = [];
  const push = (name, ok, detail = '') => report.push({ name, ok, detail });

  const provider = await login(baseUrl, DEFAULT_CREDENTIALS.provider.email, DEFAULT_CREDENTIALS.provider.password);
  const user = await login(baseUrl, DEFAULT_CREDENTIALS.user.email, DEFAULT_CREDENTIALS.user.password);

  const myServices = await httpRequest(baseUrl, 'GET', '/api/services/my-services', { token: provider.token });
  assert(myServices.ok, `provider service lookup failed: ${myServices.status}`);
  const services = Array.isArray(myServices.json) ? myServices.json : myServices.json?.data || myServices.json?.services || [];
  assert(services.length > 0, 'no provider services available for security regression');
  let serviceId = services[0].id;

  let booking;
  const existingBookings = await httpRequest(baseUrl, 'GET', '/api/bookings/my-bookings', { token: user.token });
  const userBookings = Array.isArray(existingBookings.json) ? existingBookings.json : existingBookings.json?.data || existingBookings.json?.bookings || [];
  const bookedServiceIds = new Set(userBookings.map((item) => item?.serviceId).filter(Boolean));
  const candidateServices = services.filter((item) => item?.id && !bookedServiceIds.has(item.id));
  const serviceCandidates = candidateServices.length > 0 ? candidateServices : services;

  for (const candidate of serviceCandidates) {
    const bookingCreate = await httpRequest(baseUrl, 'POST', '/api/bookings', {
      token: user.token,
      json: { serviceId: candidate.id, scheduledAt: new Date(Date.now() + 3600_000).toISOString(), location: 'Lagos', notes: 'Security regression booking' },
    });
    if (bookingCreate.status === 201 || bookingCreate.status === 200) {
      booking = bookingCreate.json?.data || bookingCreate.json || bookingCreate.json?.booking;
      serviceId = candidate.id;
      break;
    }
  }

  if (!booking) {
    booking = userBookings.find((item) => item && String(item.status).toLowerCase() === 'pending') || userBookings[0];
    if (booking) {
      serviceId = booking.serviceId || serviceId;
    }
  }
  assert(booking?.id, 'missing booking id');

  const checkout = await httpRequest(baseUrl, 'POST', `/api/bookings/${booking.id}/checkout`, { token: user.token, json: { channel: 'card' } });
  assert(checkout.status === 200 || checkout.status === 201, `checkout failed: ${checkout.status}`);
  const checkoutPayload = checkout.json?.data || checkout.json;
  assert(checkoutPayload?.reference, 'missing payment reference');

  const foreignVerify = await httpRequest(baseUrl, 'POST', '/api/payments/verify', { token: provider.token, json: { reference: checkoutPayload.reference } });
  push('foreign_payment_verification_blocked', [401, 403, 404].includes(foreignVerify.status), String(foreignVerify.status));

  const roleEscalation = await httpRequest(baseUrl, 'POST', '/api/auth/switch-role', { token: user.token, json: { switchTo: 'admin' } });
  push('role_escalation_blocked', [401, 403].includes(roleEscalation.status), String(roleEscalation.status));

  const providerId = provider.user?.id || provider.user?.userId;
  assert(providerId, 'missing provider id');
  const publicProfile = await httpRequest(baseUrl, 'GET', `/api/profiles/${providerId}`);
  const publicProfileBody = publicProfile.json?.data || publicProfile.json;
  const hasKycLeak = Boolean(publicProfileBody && (publicProfileBody.credentialData || publicProfileBody.documentUrls || publicProfileBody.reviewNote || publicProfileBody.verificationStatus));
  push('public_kyc_not_exposed', publicProfile.status === 200 && !hasKycLeak, String(publicProfile.status));

  const complete1 = await httpRequest(baseUrl, 'POST', `/api/bookings/${booking.id}/confirm`, { token: provider.token, json: {} });
  const complete2 = await httpRequest(baseUrl, 'POST', `/api/bookings/${booking.id}/start`, { token: provider.token, json: {} });
  const complete3 = await httpRequest(baseUrl, 'POST', `/api/bookings/${booking.id}/complete`, { token: provider.token, json: {} });
  assert(
    [200].includes(complete1.status) && [200].includes(complete2.status) && [200].includes(complete3.status),
    `failed to complete booking lifecycle: confirm=${complete1.status} ${complete1.text}; start=${complete2.status} ${complete2.text}; complete=${complete3.status} ${complete3.text}`,
  );

  const strangerEmail = `security.${Date.now()}@example.com`;
  const strangerRegister = await httpRequest(baseUrl, 'POST', '/api/auth/register', {
    json: { email: strangerEmail, password: 'Password123', role: 'user' },
  });
  assert(strangerRegister.status === 201, `stranger registration failed: ${strangerRegister.status}`);
  const strangerToken = strangerRegister.json?.accessToken || strangerRegister.json?.data?.accessToken;
  assert(strangerToken, 'missing stranger token');
  const review = await httpRequest(baseUrl, 'POST', '/api/reviews', {
    token: strangerToken,
    json: { serviceId, bookingId: booking.id, rating: 5, comment: 'misbinding check' },
  });
  push('review_misbinding_blocked', [400, 403].includes(review.status), String(review.status));

  const traversal = await httpRequest(baseUrl, 'GET', '/api/storage/url?key=../etc/passwd', { token: user.token });
  push('storage_traversal_blocked', traversal.status === 400, String(traversal.status));

  return report;
}

async function main() {
  const startServerFlag = process.argv.includes('--start');
  const port = START_PORT;
  const baseUrl = startServerFlag ? `http://127.0.0.1:${port}` : DEFAULT_BASE_URL;
  let server;

  try {
    if (startServerFlag) {
      console.log(`Starting API server on port ${port}...`);
      server = startServer(port);
      await waitUntilReady(baseUrl);
    }

    const report = await runSuite(baseUrl);
    console.log('\nAPI Security Regression Report');
    console.log('------------------------------');
    console.log(`Base URL: ${baseUrl}`);
    for (const entry of report) {
      console.log(`- [${entry.ok ? 'PASS' : 'FAIL'}] ${entry.name}: ${entry.detail}`);
    }
    if (report.some((entry) => !entry.ok)) {
      process.exit(1);
    }
  } finally {
    stopServer(server);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
