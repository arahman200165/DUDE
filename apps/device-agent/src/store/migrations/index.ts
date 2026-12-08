import type { Migration } from '@dude/sqlite-store';
import { migration0001 } from './0001-initial.js';
import { migration0002 } from './0002-hub-enrollment.js';
import { migration0003 } from './0003-sync.js';
import { migration0004 } from './0004-hub-proxy-pins.js';
import { migration0005 } from './0005-hub-authority-epoch.js';
import { migration0006 } from './0006-hub-trust-mode.js';
import { migration0007 } from './0007-capture-queue.js';

export type { Migration };

/** Append only; never edit a shipped migration. */
export const MIGRATIONS: readonly Migration[] = [migration0001, migration0002, migration0003, migration0004, migration0005, migration0006, migration0007];
