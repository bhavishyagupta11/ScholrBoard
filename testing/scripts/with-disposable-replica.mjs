#!/usr/bin/env node
/**
 * Launches a disposable single-node MongoDB replica set on 127.0.0.1 matching
 * validateIntegrationTestDatabaseUri (setName = qa_<SCHOLR_TEST_RUN_ID>),
 * runs the supplied command, and cleans up the process and temp directory.
 *
 * Usage:
 *   node testing/scripts/with-disposable-replica.mjs --kind=integration -- npm run test:integration
 *   node testing/scripts/with-disposable-replica.mjs --kind=e2e -- npx playwright test
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const require = createRequire(path.join(repoRoot, 'server/package.json'));
const mongoose = require('mongoose');

function parseArgs(argv) {
  let kind = 'integration';
  let dashIdx = argv.indexOf('--');
  const ownArgs = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const cmdArgs = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];
  for (const arg of ownArgs) {
    if (arg.startsWith('--kind=')) kind = arg.slice(7);
  }
  if (!['integration', 'e2e'].includes(kind)) {
    throw new Error(`Invalid --kind=${kind}; expected integration or e2e`);
  }
  if (cmdArgs.length === 0) {
    throw new Error('No command specified after --');
  }
  return { kind, cmdArgs };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function findMongodExecutable() {
  const candidates = [];
  if (process.env.MONGOD_BIN) candidates.push(process.env.MONGOD_BIN);
  const cacheDir = path.join(os.homedir(), '.cache', 'mongodb-binaries');
  if (fs.existsSync(cacheDir)) {
    for (const entry of fs.readdirSync(cacheDir)) {
      if (entry.startsWith('mongod')) candidates.push(path.join(cacheDir, entry));
    }
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'mongod.exe' : 'mongod';
}

async function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: '127.0.0.1', port });
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => { sock.destroy(); resolve(false); });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for mongod on 127.0.0.1:${port}`);
}

async function initReplicaSet(port, setName) {
  const adminUri = `mongodb://127.0.0.1:${port}/admin?directConnection=true`;
  const conn = await mongoose.createConnection(adminUri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    try {
      await conn.db.admin().command({
        replSetInitiate: {
          _id: setName,
          members: [{ _id: 0, host: `127.0.0.1:${port}` }],
        },
      });
    } catch (err) {
      if (!String(err.message).includes('already initialized')) throw err;
    }
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const hello = await conn.db.admin().command({ hello: 1 });
      if (hello.isWritablePrimary && hello.setName === setName) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Replica set ${setName} did not become writable primary in time`);
  } finally {
    await conn.close();
  }
}

async function probeStrictTlsAddress(host, address, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = tls.connect(
      { host: address, port: 443, servername: host, rejectUnauthorized: true, timeout: timeoutMs },
      () => {
        const ok = Boolean(sock.authorized);
        sock.destroy();
        done(ok);
      }
    );
    sock.once('error', () => {
      sock.destroy();
      done(false);
    });
    sock.once('timeout', () => {
      sock.destroy();
      done(false);
    });
  });
}

async function resolveTestHostNetworkOverrides() {
  const hosts = ['api.cloudinary.com', 'res.cloudinary.com', 'generativelanguage.googleapis.com'];
  const overrides = {};
  for (const host of hosts) {
    let addrs = [];
    try {
      addrs = await dns.promises.lookup(host, { all: true });
    } catch {
      continue;
    }
    if (addrs.length === 0) continue;
    const checks = await Promise.all(
      addrs.map(async (entry) => ({
        address: entry.address,
        family: entry.family,
        ok: entry.address.startsWith('64:ff9b:')
          ? false
          : await probeStrictTlsAddress(host, entry.address),
      }))
    );
    const hasFailedOrNat64 = checks.some((c) => !c.ok);
    const healthy = checks
      .filter((c) => c.ok)
      .sort((a, b) => (a.family === b.family ? 0 : a.family === 4 ? -1 : 1))
      .map(({ address, family }) => ({ address, family }));
    if (hasFailedOrNat64 && healthy.length > 0) {
      overrides[host] = healthy;
    }
  }
  return overrides;
}

async function main() {
  const { kind, cmdArgs } = parseArgs(process.argv.slice(2));
  const runId = ('v14' + crypto.randomBytes(6).toString('hex')).slice(0, 16);
  const port = await getFreePort();
  const setName = `qa_${runId}`;
  const dbName = `scholrboard_${kind}_${runId}`;
  const dbPath = fs.mkdtempSync(path.join(os.tmpdir(), `scholr-qa-${runId}-`));
  const uri = `mongodb://127.0.0.1:${port}/${dbName}?directConnection=true&replicaSet=${setName}`;
  const mongodBin = findMongodExecutable();

  const mongod = spawn(mongodBin, [
    '--replSet', setName,
    '--bind_ip', '127.0.0.1',
    '--port', String(port),
    '--dbpath', dbPath,
    '--quiet',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  let mongodErr = '';
  mongod.stderr.on('data', (d) => { mongodErr += d.toString(); });
  const mongodExit = new Promise((resolve) => mongod.once('exit', (code) => resolve(code)));

  try {
    await waitForPort(port, 15000);
    await initReplicaSet(port, setName);

    const networkOverrides = kind === 'e2e' ? await resolveTestHostNetworkOverrides() : {};
    let nodeOptions = process.env.NODE_OPTIONS || '';
    if (Object.keys(networkOverrides).length > 0) {
      const preloadHref = pathToFileURL(path.join(__dirname, 'test-host-network-preload.mjs')).href;
      nodeOptions = `${nodeOptions} --import=${preloadHref}`.trim();
      console.log('[disposable-replica] Scoped verified-TLS test DNS routes:', Object.keys(networkOverrides).join(', '));
    }

    const env = {
      ...process.env,
      ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
      ...(Object.keys(networkOverrides).length > 0
        ? { SCHOLR_TEST_HOST_VERIFIED_DNS: JSON.stringify(networkOverrides) }
        : {}),
      NODE_ENV: 'test',
      SCHOLR_TEST_RUN_ID: runId,
      MONGODB_URI: uri,
      MONGODB_URI_TEST: uri,
      JWT_SECRET: process.env.JWT_SECRET || 'disposable-qa-jwt-secret-min-32-chars-ok',
      DISABLE_TEST_AI_FALLBACK: process.env.DISABLE_TEST_AI_FALLBACK || 'false',
      ...(kind === 'e2e'
        ? {
            E2E_API_URL: process.env.E2E_API_URL || 'http://localhost:5000/api',
            E2E_BASE_URL: process.env.E2E_BASE_URL || 'http://localhost:5173',
          }
        : {}),
    };

    const [cmd, ...rest] = cmdArgs;
    const child = spawn(cmd, rest, {
      stdio: 'inherit',
      env,
      shell: process.platform === 'win32',
    });

    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (c) => resolve(c ?? 1));
    });
    process.exitCode = code;
  } catch (err) {
    console.error('[disposable-replica] Failed:', err.message);
    if (mongodErr) console.error('[mongod stderr]', mongodErr.slice(0, 1000));
    process.exitCode = 1;
  } finally {
    if (!mongod.killed) {
      mongod.kill('SIGTERM');
      await Promise.race([mongodExit, new Promise((r) => setTimeout(r, 3000))]);
      if (mongod.exitCode === null) mongod.kill('SIGKILL');
    }
    fs.rmSync(dbPath, { recursive: true, force: true });
  }
}

main();
