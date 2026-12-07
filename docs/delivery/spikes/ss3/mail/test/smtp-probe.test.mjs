import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { probe } from '../src/smtp-probe.mjs';

// Local fake MTA that ends DATA with a scripted reply, to prove the probe reports the final code correctly.
const fakeMta = (finalReply) => new Promise((resolve) => {
  const srv = net.createServer((s) => {
    s.write('220 fake ESMTP\r\n'); let data = false; let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      if (data) { if (buf.includes('\r\n.\r\n')) { s.write(finalReply + '\r\n'); data = false; } return; }
      for (const line of buf.split('\r\n').slice(0, -1)) {
        if (/^EHLO/.test(line)) s.write('250-fake\r\n250 8BITMIME\r\n'); else if (/^(MAIL|RCPT)/.test(line)) s.write('250 ok\r\n'); else if (line === 'DATA') { s.write('354 go\r\n'); data = true; buf = ''; return; } else if (line === 'QUIT') s.end('221 bye\r\n');
      }
      buf = '';
    });
  });
  srv.listen(0, '127.0.0.1', () => resolve(srv));
});
for (const [reply, expected] of [['250 2.0.0 queued', 250], ['451 4.3.0 temporary failure, try later', 451], ['550 5.7.1 rejected', 550]]) {
  test(`probe reports the final DATA reply: ${expected}`, async () => {
    const srv = await fakeMta(reply);
    const r = await probe({ host: '127.0.0.1', port: srv.address().port, from: 'a@example.org', to: 'save@example.net' });
    assert.equal(r.finalCode, expected);
    srv.close();
  });
}
