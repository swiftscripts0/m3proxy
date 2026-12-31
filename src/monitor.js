// Lightweight VPS health monitor for cfprox.
// Checks local proxy latency, TCP socket states, CPU load, RAM, and PM2 workers,
// and posts an alert (plus a recovery notice) to a Discord webhook when anything
// looks slow or unhealthy.
//
// Usage:
//   DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/... node src/monitor.js
//   node src/monitor.js --test   # send a one-off status embed immediately
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const execFileAsync = promisify(execFile);

const WEBHOOK_URL = (process.env.DISCORD_WEBHOOK_URL || '').trim();
const PORT = Number(process.env.PORT || 8787);
const TARGET_URL = process.env.MONITOR_URL || `http://127.0.0.1:${PORT}/`;
const INTERVAL_MS = Number(process.env.MONITOR_INTERVAL_MS || 60_000);
const SLOW_MS = Number(process.env.SLOW_THRESHOLD_MS || 1000);
const CLOSE_WAIT_LIMIT = Number(process.env.CLOSE_WAIT_THRESHOLD || 50);
const TIME_WAIT_LIMIT = Number(process.env.TIME_WAIT_THRESHOLD || 10_000);
const MEM_PCT_LIMIT = Number(process.env.MEM_THRESHOLD_PCT || 85);
const COOLDOWN_MS = Number(process.env.ALERT_COOLDOWN_MS || 5 * 60_000);
const TEST_MODE = process.argv.includes('--test');

if (!WEBHOOK_URL) {
  console.error('Missing DISCORD_WEBHOOK_URL in .env or environment.');
  process.exit(1);
}

async function checkProxy() {
  const start = performance.now();
  try {
    const res = await fetch(TARGET_URL, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    const ms = Math.round(performance.now() - start);
    return { ok: res.ok, status: res.status, ms, error: null };
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    return { ok: false, status: 0, ms, error: err?.message || String(err) };
  }
}

async function getTcpStats() {
  const counts = { estab: 0, closeWait: 0, timeWait: 0, total: 0 };
  try {
    const { stdout } = await execFileAsync('ss', ['-tan'], { timeout: 3000 });
    const lines = stdout.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const state = lines[i].trim().split(/\s+/)[0];
      if (!state) continue;
      counts.total++;
      if (state === 'ESTAB') counts.estab++;
      else if (state === 'CLOSE-WAIT') counts.closeWait++;
      else if (state === 'TIME-WAIT') counts.timeWait++;
    }
    return counts;
  } catch {
    return null;
  }
}

async function getPm2Stats() {
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 3000 });
    const list = JSON.parse(stdout);
    const workers = list.filter((p) => p.name === 'm3proxy');
    if (!workers.length) return null;
    return workers.map((w) => {
      const memMb = Math.round((w.monit?.memory || 0) / 1024 / 1024);
      const cpu = w.monit?.cpu ?? 0;
      const restarts = w.pm2_env?.restart_time ?? 0;
      const status = w.pm2_env?.status || 'unknown';
      return `pid ${w.pid || '-'}: ${status}, ${cpu}% CPU, ${memMb}MB, ↺${restarts}`;
    });
  } catch {
    return null;
  }
}

function getSystemStats() {
  const totalMem = os.totalmem();
  const usedMem = totalMem - os.freemem();
  const memPct = Math.round((usedMem / totalMem) * 100);
  const load = os.loadavg().map((n) => n.toFixed(2));
  const cores = os.cpus().length || 1;
  return {
    memPct,
    usedGb: (usedMem / 1024 / 1024 / 1024).toFixed(2),
    totalGb: (totalMem / 1024 / 1024 / 1024).toFixed(2),
    load1: Number(load[0]),
    loadStr: load.join(' / '),
    cores,
  };
}

function findProblems(proxy, tcp, sys) {
  const issues = [];
  if (!proxy.ok) {
    issues.push(`Proxy unreachable (${proxy.error || `HTTP ${proxy.status}`})`);
  } else if (proxy.ms > SLOW_MS) {
    issues.push(`Slow response: ${proxy.ms}ms (threshold ${SLOW_MS}ms)`);
  }
  if (tcp) {
    if (tcp.closeWait > CLOSE_WAIT_LIMIT) issues.push(`High CLOSE-WAIT: ${tcp.closeWait}`);
    if (tcp.timeWait > TIME_WAIT_LIMIT) issues.push(`High TIME-WAIT: ${tcp.timeWait}`);
  }
  if (sys.memPct > MEM_PCT_LIMIT) issues.push(`High RAM: ${sys.memPct}%`);
  if (sys.load1 > sys.cores * 1.5) issues.push(`High CPU load: ${sys.load1} (${sys.cores} cores)`);
  return issues;
}

async function sendDiscord(title, color, description, proxy, tcp, sys, pm2) {
  const fields = [
    {
      name: 'Proxy',
      value: proxy.ok ? `HTTP ${proxy.status} in **${proxy.ms}ms**` : `DOWN (${proxy.error || `HTTP ${proxy.status}`})`,
      inline: true,
    },
    {
      name: 'System',
      value: `RAM: **${sys.memPct}%** (${sys.usedGb}/${sys.totalGb} GB)\nLoad: **${sys.loadStr}** (${sys.cores}c)`,
      inline: true,
    },
  ];

  if (tcp) {
    fields.push({
      name: 'TCP Sockets',
      value: `Total: ${tcp.total} | ESTAB: ${tcp.estab}\nCLOSE-WAIT: **${tcp.closeWait}** | TIME-WAIT: ${tcp.timeWait}`,
      inline: false,
    });
  }

  if (pm2) {
    fields.push({
      name: 'PM2 (m3proxy)',
      value: pm2.join('\n'),
      inline: false,
    });
  }

  const res = await fetch(WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      embeds: [{
        title,
        description,
        color,
        fields,
        footer: { text: os.hostname() },
        timestamp: new Date().toISOString(),
      }],
    }),
  });
  if (!res.ok) {
    console.error(`Discord webhook failed: HTTP ${res.status}`);
  }
}

let inAlert = false;
let lastAlertAt = 0;

async function runCheck() {
  const [proxy, tcp, pm2] = await Promise.all([checkProxy(), getTcpStats(), getPm2Stats()]);
  const sys = getSystemStats();
  const issues = findProblems(proxy, tcp, sys);

  if (TEST_MODE) {
    const title = issues.length ? 'm3proxy Status (Issues Detected)' : 'm3proxy Status (Healthy)';
    const color = issues.length ? 0xe74c3c : 0x2ecc71;
    await sendDiscord(title, color, issues.join('\n') || 'All checks look good.', proxy, tcp, sys, pm2);
    console.log('Test webhook sent.');
    return;
  }

  const now = Date.now();
  if (issues.length > 0) {
    if (!inAlert || now - lastAlertAt >= COOLDOWN_MS) {
      inAlert = true;
      lastAlertAt = now;
      await sendDiscord('m3proxy Alert', 0xe74c3c, issues.map((i) => `- ${i}`).join('\n'), proxy, tcp, sys, pm2);
    }
  } else if (inAlert) {
    inAlert = false;
    await sendDiscord('m3proxy Recovered', 0x2ecc71, 'Latency, TCP sockets, and system load are back to normal.', proxy, tcp, sys, pm2);
  }
}

if (TEST_MODE) {
  await runCheck();
} else {
  console.log(`Monitoring ${TARGET_URL} every ${INTERVAL_MS / 1000}s (slow > ${SLOW_MS}ms)`);
  await runCheck();
  setInterval(() => {
    runCheck().catch((err) => console.error('Monitor check error:', err));
  }, INTERVAL_MS);
}
