#!/usr/bin/env node
// Minimal SMTP client (node:net only) that prints the SERVER'S FINAL REPLY CODE for one message: the sender-visible outcome.
//   node src/smtp-probe.mjs --mx route1.mx.cloudflare.net --to save@example.net --from probe@your-domain.example [--port 25] [--helo your.host.name]
// 2xx = accepted, 4xx = temporary failure (a real MTA queues and retries), 5xx = permanent (a real MTA bounces).
// Outbound port 25 is blocked on many home/ISP networks; if so run it from a VPS or use a real sender (see RESULTS.md live test).
import net from 'node:net';
import { parseArgs } from 'node:util';

export function probe({ host, port = 25, from, to, helo = 'probe.invalid', body, timeoutMs = 60_000 }) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host); s.setTimeout(timeoutMs, () => { s.destroy(); reject(new Error('timeout')); });
    const steps = [null, `EHLO ${helo}`, `MAIL FROM:<${from}>`, `RCPT TO:<${to}>`, 'DATA'];
    let i = 0, buf = '', phase = 'cmd'; const transcript = [];
    s.on('data', (d) => {
      buf += d.toString('latin1');
      for (;;) { // one complete (possibly multi-line) reply at a time
        const m = /^(?:\d{3}-.*\r\n)*\d{3} .*\r\n/.exec(buf); if (!m) return;
        const reply = m[0]; buf = buf.slice(reply.length); const code = Number(reply.slice(0, 3)); transcript.push(reply.trim());
        if (phase === 'end') { s.end('QUIT\r\n'); return resolve({ finalCode: code, finalReply: reply.trim(), transcript }); }
        if (code >= 400) { s.end('QUIT\r\n'); return resolve({ finalCode: code, finalReply: reply.trim(), transcript, stage: steps[i] ?? 'greeting' }); }
        if (phase === 'data') { s.write(`${body ?? `From: <${from}>\r\nTo: <${to}>\r\nSubject: dude probe\r\nMessage-ID: <${Date.now()}@probe.invalid>\r\n\r\nprobe\r\n`}\r\n.\r\n`); phase = 'end'; continue; }
        i++; if (i < steps.length) { s.write(steps[i] + '\r\n'); if (steps[i] === 'DATA') phase = 'data'; }
      }
    });
    s.on('error', reject);
  });
}
if (process.argv[1]?.endsWith('smtp-probe.mjs')) {
  const { values: a } = parseArgs({ options: { mx: { type: 'string' }, to: { type: 'string' }, from: { type: 'string' }, port: { type: 'string', default: '25' }, helo: { type: 'string' } } });
  if (!a.mx || !a.to || !a.from) { console.error('usage: --mx <host> --to <rcpt> --from <sender> [--port 25] [--helo name]'); process.exit(2); }
  const r = await probe({ host: a.mx, port: Number(a.port), from: a.from, to: a.to, helo: a.helo });
  console.log(r.transcript.join('\n')); console.log(`\nFINAL REPLY CODE: ${r.finalCode} -> ${r.finalCode < 300 ? 'accepted' : r.finalCode < 500 ? 'TEMPORARY failure (sender retries)' : 'PERMANENT failure (sender bounces)'}`);
}
