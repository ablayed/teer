import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { startLocalRedis } from './local-redis.mjs';

// Run only the existing M1 Server Action cases for the four named actors and tenant A.
// The M1 harness validates loopback targets and observes database effects after each call.
for (const line of fs.readFileSync('.env.test', 'utf8').split(/\r?\n/)) {
  const match = line.match(/^([A-Za-z_][A-Za-z_0-9]*)=(.*)$/);
  if (match) process.env[match[1]] = match[2].replace(/^["']|["']$/g, '');
}
const origin = new URL(process.env.SUPABASE_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL);
assert.equal(origin.hostname, '127.0.0.1');
assert.equal(origin.port, '54321');
fs.mkdirSync('test-results', { recursive: true });
const redis = await startLocalRedis();
try {
  const child = spawn(
    process.execPath,
    [
      '--test',
      '--test-concurrency=1',
      '--test-name-pattern=^Action/.+/(anonymous|driver-A|owner-B|owner-A)/A$',
      'tests/security/m1-authorization-matrix.mjs',
    ],
    {
      env: {
        ...process.env,
        M1_SUBREQUEST_TEST: '1',
        M1_LOCAL_REDIS_URL: redis.url,
        M1_LOCAL_REDIS_TOKEN: redis.token,
        M1_RESULTS_PATH: 'test-results/session-a2-subrequest.json',
      },
      stdio: 'inherit',
      windowsHide: true,
    },
  );
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
  process.exitCode = status;
  const results = JSON.parse(fs.readFileSync('test-results/session-a2-subrequest.json', 'utf8'));
  assert.equal(results.executed, 52, 'subset must cover 13 actions × four actors');
} finally {
  await redis.stop();
}
