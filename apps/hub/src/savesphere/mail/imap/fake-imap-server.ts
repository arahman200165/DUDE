import net from 'node:net';
import tls from 'node:tls';
import { generateSelfSigned } from '../../../tls/self-signed.js';

/**
 * SPEC-ONLY (never imported by production code, like `gmail/fake-google.ts` and `graph/fake-graph.ts`): a minimal IMAP4rev1 server on a real local socket, because `imapflow` needs one. It speaks implicit TLS
 * (`mode: 'tls'`) or a plain greeting with STARTTLS (`mode: 'starttls'`) with a throwaway self-signed certificate (`generateSelfSigned`, SAN `localhost`, `127.0.0.1`, `::1` and the extra names given), and supports
 * CAPABILITY, STARTTLS, LOGIN, AUTHENTICATE PLAIN (with or without an initial response), ID, NAMESPACE, ENABLE, LIST (reference and pattern), STATUS, EXAMINE and SELECT, `UID FETCH` and `FETCH` (`UID`,
 * `FLAGS`, `RFC822.SIZE`, `BODY[]` and `BODY.PEEK[]`), `UID SEARCH` and `SEARCH` (`ALL`), NOOP, CLOSE and LOGOUT, with literals in commands.
 *
 * It RECORDS every command a client sends (`commands`: the verb, `UID FETCH` and `UID SEARCH` as two words; `lines`: the command text with a LOGIN or AUTHENTICATE argument replaced, so a recording can
 * never hold the password), which is how the read-only specs prove that a run sent nothing but read commands. A mutating verb (STORE, EXPUNGE, COPY, MOVE, APPEND, DELETE, CREATE, RENAME, SUBSCRIBE...) is recorded
 * and answered `NO`, and a `SELECT` is served as read-write and RECORDED so a spec can catch it. Failure modes: `failAuth`, `silentGreeting` (never greets), `stall` (never answers the named verbs), `dropOnFetchUid`
 * (destroys the socket when that UID's body is requested: a crash in the middle of a run), `sizeLie` (a UID's `RFC822.SIZE` as the server says it, without holding that many bytes).
 */
export interface FakeImapMessage {
  uid: number;
  raw: Buffer;
  flags: string[];
}

export interface FakeImapFolder {
  name: string;
  uidValidity: number;
  uidNext: number;
  messages: FakeImapMessage[];
  specialUse?: string;
}

export interface FakeImapOptions {
  mode: 'tls' | 'starttls';
  user?: string;
  password?: string;
  /** Extra names for the certificate SAN (for example `imap.test`). */
  names?: readonly string[];
  /** For `starttls`: whether STARTTLS is advertised and accepted (default yes). */
  offerStartTls?: boolean;
}

const MUTATING = new Set(['STORE', 'UID STORE', 'EXPUNGE', 'UID EXPUNGE', 'COPY', 'UID COPY', 'MOVE', 'UID MOVE', 'APPEND', 'DELETE', 'CREATE', 'RENAME', 'SUBSCRIBE', 'UNSUBSCRIBE', 'SETQUOTA']);

export class FakeImapServer {
  readonly user: string;
  readonly password: string;
  readonly folders = new Map<string, FakeImapFolder>();
  /** Every command received, in order: `CAPABILITY`, `LOGIN`, `EXAMINE`, `UID FETCH`... */
  readonly commands: string[] = [];
  /** The same commands as text, credentials removed. */
  readonly lines: string[] = [];
  connections = 0;
  failAuth = false;
  silentGreeting = false;
  readonly stall = new Set<string>();
  dropOnFetchUid: number | undefined;
  readonly sizeLie = new Map<number, number>();
  readonly certPem: string;
  readonly keyPem: string;
  port = 0;
  private server: net.Server | tls.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private readonly options: FakeImapOptions;

  constructor(options: FakeImapOptions) {
    this.options = options;
    this.user = options.user ?? 'owner@example.test';
    this.password = options.password ?? 'app password NOT-REAL 1234';
    const identity = generateSelfSigned({ hubInstanceId: 'fake-imap-0000', extraNames: options.names ?? [] });
    this.certPem = identity.certPem;
    this.keyPem = identity.keyPem;
    this.addFolder('INBOX');
  }

  addFolder(name: string, specialUse?: string): FakeImapFolder {
    const folder: FakeImapFolder = { name, uidValidity: 1000 + this.folders.size, uidNext: 1, messages: [], ...(specialUse === undefined ? {} : { specialUse }) };
    this.folders.set(name, folder);
    return folder;
  }

  folder(name = 'INBOX'): FakeImapFolder {
    const folder = this.folders.get(name);
    if (folder === undefined) throw new Error(`no folder ${name}`);
    return folder;
  }

  /** Delivers a message (UIDs ascend). */
  add(raw: string | Buffer, folderName = 'INBOX'): number {
    const folder = this.folder(folderName);
    const uid = folder.uidNext;
    folder.uidNext += 1;
    folder.messages.push({ uid, raw: typeof raw === 'string' ? Buffer.from(raw.replace(/\r?\n/g, '\r\n'), 'utf8') : raw, flags: [] });
    return uid;
  }

  /** The server restores the mailbox from a backup: a new UIDVALIDITY, UIDs start again (the messages keep their text). */
  renumber(folderName = 'INBOX'): void {
    const folder = this.folder(folderName);
    folder.uidValidity += 7777;
    const kept = folder.messages.map((m) => m.raw);
    folder.messages = [];
    folder.uidNext = 1;
    for (const raw of kept) this.add(raw, folderName);
  }

  /** The verbs that changed anything or selected read-write: must be empty for a read-only client. */
  get mutatingCommands(): string[] {
    return this.commands.filter((c) => MUTATING.has(c) || c === 'SELECT');
  }

  start(): Promise<number> {
    const onSocket = (socket: net.Socket): void => this.accept(socket);
    this.server = this.options.mode === 'tls'
      ? tls.createServer({ key: this.keyPem, cert: this.certPem }, onSocket)
      : net.createServer(onSocket);
    this.server.on('tlsClientError', () => undefined);
    return new Promise((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        this.port = (this.server!.address() as net.AddressInfo).port;
        resolve(this.port);
      });
    });
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => { if (this.server === undefined) resolve(); else this.server.close(() => resolve()); });
  }

  // ---- protocol -----------------------------------------------------------------------------------------------------------------------------

  private accept(socketIn: net.Socket): void {
    this.connections += 1;
    let socket: net.Socket = socketIn;
    this.sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => { this.sockets.delete(socket); });
    const state = { authed: false, selected: undefined as FakeImapFolder | undefined, buffer: Buffer.alloc(0), literal: undefined as { need: number; parts: string[]; tag: string; head: string } | undefined, saslTag: undefined as string | undefined };
    const write = (data: string | Buffer): void => { if (!socket.destroyed) socket.write(data); };
    const capability = (): string => {
      const tlsOn = this.options.mode === 'tls' || socket instanceof tls.TLSSocket;
      const caps = ['IMAP4rev1', 'ID', 'NAMESPACE', 'UIDPLUS', 'LITERAL+', 'SASL-IR'];
      if (this.options.mode === 'starttls' && !tlsOn && this.options.offerStartTls !== false) caps.push('STARTTLS');
      if (this.options.mode === 'starttls' && !tlsOn) caps.push('LOGINDISABLED');
      else caps.push('AUTH=PLAIN');
      return caps.join(' ');
    };
    const ok = (tag: string, text: string): void => write(`${tag} OK ${text}\r\n`);
    const no = (tag: string, text: string): void => write(`${tag} NO ${text}\r\n`);
    const login = (tag: string, user: string, pass: string): void => {
      if (this.failAuth || user !== this.user || pass !== this.password) { write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`); return; }
      state.authed = true;
      write(`${tag} OK [CAPABILITY ${capability()}] Logged in\r\n`);
    };

    const handle = (tag: string, text: string): void => {
      const upper = text.trim();
      const firstSpace = upper.indexOf(' ');
      const verbWord = (firstSpace === -1 ? upper : upper.slice(0, firstSpace)).toUpperCase();
      const rest = firstSpace === -1 ? '' : upper.slice(firstSpace + 1);
      let verb = verbWord;
      let args = rest;
      if (verbWord === 'UID') {
        const second = rest.indexOf(' ');
        verb = `UID ${(second === -1 ? rest : rest.slice(0, second)).toUpperCase()}`;
        args = second === -1 ? '' : rest.slice(second + 1);
      }
      this.commands.push(verb);
      this.lines.push(verbWord === 'LOGIN' || verbWord === 'AUTHENTICATE' ? `${verbWord} <redacted>` : `${verb} ${args}`.trim());
      if (this.stall.has(verb)) return;
      switch (verb) {
        case 'CAPABILITY': write(`* CAPABILITY ${capability()}\r\n`); ok(tag, 'CAPABILITY completed'); return;
        case 'NOOP': ok(tag, 'NOOP completed'); return;
        case 'ID': write('* ID NIL\r\n'); ok(tag, 'ID completed'); return;
        case 'ENABLE': write('* ENABLED\r\n'); ok(tag, 'ENABLE completed'); return;
        case 'NAMESPACE': write('* NAMESPACE (("" "/")) NIL NIL\r\n'); ok(tag, 'NAMESPACE completed'); return;
        case 'STARTTLS': {
          if (this.options.mode !== 'starttls' || this.options.offerStartTls === false || socket instanceof tls.TLSSocket) { no(tag, 'STARTTLS not available'); return; }
          write(`${tag} OK Begin TLS negotiation now\r\n`);
          const secureContext = tls.createSecureContext({ key: this.keyPem, cert: this.certPem });
          const secure = new tls.TLSSocket(socket, { isServer: true, secureContext });
          secure.on('error', () => undefined);
          secure.on('data', (chunk) => onData(Buffer.from(chunk)));
          secure.on('close', () => { this.sockets.delete(secure); });
          this.sockets.add(secure);
          socket.removeAllListeners('data');
          socket = secure;
          return;
        }
        case 'LOGIN': {
          const parsed = parseArgs(args);
          login(tag, parsed[0] ?? '', parsed[1] ?? '');
          return;
        }
        case 'AUTHENTICATE': {
          const parts = args.split(/\s+/);
          if ((parts[0] ?? '').toUpperCase() !== 'PLAIN') { no(tag, 'unsupported mechanism'); return; }
          const decode = (b64: string): void => {
            const fields = Buffer.from(b64, 'base64').toString('utf8').split('\0');
            login(tag, fields[1] ?? '', fields[2] ?? '');
          };
          if (parts[1] !== undefined && parts[1] !== '') decode(parts[1]);
          else { state.saslTag = tag; write('+ \r\n'); }
          return;
        }
        case 'LOGOUT': write('* BYE logging out\r\n'); ok(tag, 'LOGOUT completed'); socket.end(); return;
        default: break;
      }
      if (!state.authed) { write(`${tag} NO [AUTHENTICATIONFAILED] Authenticate first\r\n`); return; }
      switch (verb) {
        case 'LSUB':
        case 'LIST': {
          const parsed = parseArgs(args);
          if ((parsed[0] ?? '') === '' && (parsed[1] ?? '') === '') write(`* ${verb} (\\Noselect) "/" ""\r\n`);
          else {
            for (const folder of this.folders.values()) write(`* ${verb} (\\HasNoChildren${folder.specialUse === undefined ? '' : ` ${folder.specialUse}`}) "/" "${folder.name}"\r\n`);
            write(`* ${verb} (\\Noselect \\HasChildren) "/" "[Gmail]"\r\n`);
          }
          ok(tag, `${verb} completed`);
          return;
        }
        case 'STATUS': {
          const folder = this.folders.get(parseArgs(args)[0] ?? '');
          if (folder === undefined) { no(tag, '[NONEXISTENT] No such mailbox'); return; }
          write(`* STATUS "${folder.name}" (MESSAGES ${folder.messages.length} UIDNEXT ${folder.uidNext} UIDVALIDITY ${folder.uidValidity})\r\n`);
          ok(tag, 'STATUS completed');
          return;
        }
        case 'EXAMINE':
        case 'SELECT': {
          const folder = this.folders.get(parseArgs(args)[0] ?? '');
          if (folder === undefined) { no(tag, '[NONEXISTENT] Mailbox does not exist'); return; }
          state.selected = folder;
          write(`* ${folder.messages.length} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${folder.uidValidity}] UIDs valid\r\n* OK [UIDNEXT ${folder.uidNext}] Predicted next UID\r\n* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)\r\n* OK [PERMANENTFLAGS ${verb === 'SELECT' ? '(\\Seen \\Deleted \\*)' : '()'}] Limited\r\n`);
          write(`${tag} OK [${verb === 'SELECT' ? 'READ-WRITE' : 'READ-ONLY'}] ${verb} completed\r\n`);
          return;
        }
        case 'CLOSE': state.selected = undefined; ok(tag, 'CLOSE completed'); return;
        case 'UID SEARCH':
        case 'SEARCH': {
          if (state.selected === undefined) { no(tag, 'No mailbox selected'); return; }
          const uids = state.selected.messages.map((m) => (verb === 'UID SEARCH' ? m.uid : state.selected!.messages.indexOf(m) + 1));
          write(`* SEARCH${uids.map((u) => ` ${u}`).join('')}\r\n`);
          ok(tag, 'SEARCH completed');
          return;
        }
        case 'UID FETCH':
        case 'FETCH': {
          const folder = state.selected;
          if (folder === undefined) { no(tag, 'No mailbox selected'); return; }
          const open = args.indexOf(' ');
          const set = args.slice(0, open);
          const items = args.slice(open + 1).toUpperCase();
          const byUid = verb === 'UID FETCH';
          const wantsBody = /BODY(?:\.PEEK)?\[\]/.test(items);
          const wantsSize = items.includes('RFC822.SIZE');
          const wantsFlags = items.includes('FLAGS');
          const max = Math.max(0, ...folder.messages.map((m) => (byUid ? m.uid : folder.messages.indexOf(m) + 1)));
          const wanted = parseSet(set, max);
          for (const message of folder.messages) {
            const seq = folder.messages.indexOf(message) + 1;
            if (!wanted(byUid ? message.uid : seq)) continue;
            if (wantsBody && this.dropOnFetchUid === message.uid) { socket.destroy(); return; }
            const parts: string[] = [`UID ${message.uid}`];
            if (wantsFlags) parts.push(`FLAGS (${message.flags.join(' ')})`);
            if (wantsSize) parts.push(`RFC822.SIZE ${this.sizeLie.get(message.uid) ?? message.raw.byteLength}`);
            if (wantsBody) {
              write(Buffer.concat([Buffer.from(`* ${seq} FETCH (${parts.join(' ')} BODY[] {${message.raw.byteLength}}\r\n`), message.raw, Buffer.from(')\r\n')]));
            } else write(`* ${seq} FETCH (${parts.join(' ')})\r\n`);
          }
          ok(tag, 'FETCH completed');
          return;
        }
        default:
          if (MUTATING.has(verb)) { no(tag, 'This server is a read-only fake'); return; }
          write(`${tag} BAD Unknown command\r\n`);
      }
    };

    const onData = (chunk: Buffer): void => {
      state.buffer = Buffer.concat([state.buffer, chunk]);
      for (;;) {
        if (state.literal !== undefined) {
          // The command continues after the literal on the same line: wait for the literal AND the end of that line.
          const need = state.literal.need;
          const tailEnd = state.buffer.byteLength < need ? -1 : state.buffer.indexOf('\r\n', need);
          if (tailEnd === -1) return;
          const literal = state.buffer.subarray(0, need).toString('utf8');
          const tail = state.buffer.subarray(need, tailEnd).toString('utf8');
          state.buffer = state.buffer.subarray(tailEnd + 2);
          const pending = state.literal;
          state.literal = undefined;
          handle(pending.tag, `${pending.head}${JSON.stringify(literal)}${tail}`);
          continue;
        }
        const lineEnd = state.buffer.indexOf('\r\n');
        if (lineEnd === -1) return;
        const line = state.buffer.subarray(0, lineEnd).toString('utf8');
        state.buffer = state.buffer.subarray(lineEnd + 2);
        if (state.saslTag !== undefined) {
          const tag = state.saslTag;
          state.saslTag = undefined;
          const fields = Buffer.from(line.trim(), 'base64').toString('utf8').split('\0');
          login(tag, fields[1] ?? '', fields[2] ?? '');
          continue;
        }
        const space = line.indexOf(' ');
        const tag = space === -1 ? line : line.slice(0, space);
        const text = space === -1 ? '' : line.slice(space + 1);
        const literal = /\{(\d+)\+?\}$/.exec(text);
        if (literal !== null) {
          // A command argument as a literal: acknowledge, read it, then run the command with the literal quoted.
          const plus = text.endsWith('+}');
          if (!plus) write('+ ready\r\n');
          state.literal = { need: Number(literal[1]), parts: [], tag, head: text.slice(0, literal.index) };
          continue;
        }
        handle(tag, text);
      }
    };

    socket.on('data', onData);
    if (!this.silentGreeting) write(`* OK [CAPABILITY ${capability()}] fake IMAP ready\r\n`);
  }
}

/** Arguments as plain strings: atoms, quoted strings (with `\"` and `\\`), and the JSON-quoted literals the reader above substitutes. A parenthesised list is one raw argument. */
function parseArgs(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === ' ') { i += 1; continue; }
    if (c === '"') {
      let value = '';
      i += 1;
      while (i < text.length && text[i] !== '"') {
        if (text[i] === '\\' && i + 1 < text.length) { value += text[i + 1]; i += 2; } else { value += text[i]; i += 1; }
      }
      i += 1;
      out.push(value);
      continue;
    }
    if (c === '(') {
      let depth = 0;
      const start = i;
      for (; i < text.length; i += 1) {
        if (text[i] === '(') depth += 1;
        if (text[i] === ')') { depth -= 1; if (depth === 0) { i += 1; break; } }
      }
      out.push(text.slice(start, i));
      continue;
    }
    const end = text.indexOf(' ', i);
    out.push(text.slice(i, end === -1 ? text.length : end));
    i = end === -1 ? text.length : end;
  }
  return out;
}

/** A sequence set (`1`, `3:5`, `7:*`, `1,4:6`) as a predicate; `*` is `max`. */
function parseSet(set: string, max: number): (n: number) => boolean {
  const ranges = set.split(',').map((part) => {
    const [a, b] = part.split(':');
    const lo = a === '*' ? max : Number(a);
    const hi = b === undefined ? lo : b === '*' ? max : Number(b);
    return [Math.min(lo, hi), Math.max(lo, hi)] as const;
  });
  return (n) => ranges.some(([lo, hi]) => n >= lo && n <= hi);
}
