const baseUrl = (process.env.LOAD_TEST_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const totalRequests = Math.max(1, Number(process.env.LOAD_TEST_REQUESTS ?? 200));
const concurrency = Math.max(1, Number(process.env.LOAD_TEST_CONCURRENCY ?? 10));
const invite = process.env.LOAD_TEST_INVITE?.trim() || '';
const paths = (process.env.LOAD_TEST_PATHS ?? '/api/health,/api/workspace')
  .split(',')
  .map((path) => path.trim())
  .filter(Boolean);

interface Sample {
  durationMs: number;
  status: number;
  ok: boolean;
}

const samples: Sample[] = [];
const statuses = new Map<number, number>();
let next = 0;

async function worker() {
  while (next < totalRequests) {
    const index = next++;
    const path = paths[index % paths.length] ?? '/api/health';
    const started = performance.now();
    let status = 0;
    try {
      const response = await fetch(`${baseUrl}${path}`, {
        headers: invite ? { 'X-Sky-Vault-Invite': invite } : {},
      });
      status = response.status;
      await response.arrayBuffer();
    } catch {
      status = 0;
    }
    const durationMs = performance.now() - started;
    samples.push({ durationMs, status, ok: status >= 200 && status < 300 });
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
}

function percentile(values: number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index] ?? 0;
}

async function main() {
  if (!paths.length) {
    console.error('FAIL LOAD_TEST_PATHS is empty');
    process.exitCode = 1;
    return;
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const failures = samples.filter((sample) => !sample.ok).length;
  const durations = samples.map((sample) => sample.durationMs);
  const statusText = [...statuses.entries()]
    .sort(([a], [b]) => a - b)
    .map(([status, count]) => `${status || 'network'}:${count}`)
    .join(' ');
  console.info(`Requests: ${samples.length} (concurrency ${concurrency})`);
  console.info(`Statuses: ${statusText}`);
  console.info(`Latency ms: p50=${percentile(durations, 0.5).toFixed(1)} p95=${percentile(durations, 0.95).toFixed(1)} max=${Math.max(...durations).toFixed(1)}`);
  console.info(`${failures ? 'FAIL' : 'PASS'} Load test${failures ? `: ${failures} failed response(s)` : ''}`);
  if (failures) process.exitCode = 1;
}

void main();
