import { MAIL_WORKER_CONCURRENCY } from './mail-types.js';

/**
 * The mail worker slots (32-SS3, Milestones 905 and 906, PD-192): how many mail child processes (`mail.parse` AND `mail.dkim`) run at once. ONE `MailSlots` is shared by the parser and the DKIM
 * verifier, so the cap holds for both together (a parse costs about 120 to 145 MB of RSS on a 25 MiB message and DKIM about 170 MB more). A caller that finds every slot taken waits, in order.
 */
export interface MailSlots {
  acquire(): Promise<void>;
  release(): void;
}

export function createMailSlots(concurrency: number = MAIL_WORKER_CONCURRENCY): MailSlots {
  const slots = Math.max(1, Math.trunc(concurrency));
  let running = 0;
  const waiting: Array<() => void> = [];
  return {
    acquire: () => {
      if (running < slots) { running += 1; return Promise.resolve(); }
      return new Promise((resolve) => { waiting.push(() => { running += 1; resolve(); }); });
    },
    release: () => {
      running -= 1;
      waiting.shift()?.();
    },
  };
}
