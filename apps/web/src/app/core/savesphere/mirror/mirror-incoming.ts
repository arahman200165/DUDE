import type {
  DesktopHubResult, DesktopMirrorIncomingEvent, DesktopMirrorIncomingResult, DesktopSaveSphereBridge,
} from '@dude-devtools/contracts/shared/models/platform-bridge.model';
import type { MirrorMergeFn } from '@dude-devtools/savesphere';
import { planIncoming } from './mirror-incoming-rules';
import type { IncomingCollection, IncomingContext, IncomingItem, IncomingPlan } from './mirror-incoming-rules';

/**
 * Executes what the incoming rules decide (32-SS3, Milestone 920, PD-195): plain TypeScript with no Angular and no Yjs. Main watches, reads and journals; this takes the events it queued
 * (`takeIncoming`), plans each with the pure rules, applies the plan through the replica (document edits through the injected `IncomingDocs`, metadata through `editItem`, trash and restore through
 * the replica's own calls) and answers (`resolveIncoming`). One event at a time, so two edits never race on one document. A failure that a retry can fix answers `retry` (main offers the event again
 * later); nothing is ever hard-deleted: a deleted file moves its item to the SaveSphere trash.
 */
export type IncomingReplica = Pick<DesktopSaveSphereBridge, 'getItem' | 'listCollections' | 'listAttachments' | 'editItem' | 'createItem' | 'trashItem' | 'restoreItem'>;
export interface IncomingBridge {
  takeIncoming(params?: { readonly limit?: number }): Promise<DesktopHubResult<{ readonly events: readonly DesktopMirrorIncomingEvent[]; readonly remaining: number }>>;
  resolveIncoming(result: DesktopMirrorIncomingResult): Promise<DesktopHubResult<{ readonly ok: true }>>;
}
/** The document side (Yjs; loaded lazily by the caller). */
export interface IncomingDocs {
  /** The note's Markdown as the mirror writes it (`noteToMarkdown`, no front matter). */
  readBody(itemId: string): Promise<string>;
  /** Applies `body` as a minimal forward edit that keeps block IDs; rejects when the change did not reach the replica. */
  applyBody(itemId: string, body: string, options: { readonly trustBlockIds: boolean }): Promise<void>;
}

export interface MirrorIncomingStats { applied: number; created: number; trashed: number; conflicts: number; ignored: number; refused: number; retried: number; warnings: number }

/** What turning ONE event into ONE answer needs. Every source of file changes feeds the same handler: the mirror's folders (Milestone 920) and an external-editor session's copy (Milestone 921, PD-196). */
export interface MirrorIncomingHandlerOptions {
  readonly replica: () => IncomingReplica | undefined;
  readonly docs: IncomingDocs;
  readonly mergeText: MirrorMergeFn;
}

export interface MirrorIncomingRunnerOptions extends MirrorIncomingHandlerOptions {
  readonly bridge: IncomingBridge;
  /** Events per `takeIncoming` call. Default 10. */
  readonly batch?: number;
}

const unwrap = <T>(result: DesktopHubResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code);
  return result.result;
};

/**
 * The one place a change to a file becomes a change to a note: plan with the pure rules (`planIncoming`: same-block check, `mergeText3` through `decideMirrorMerge`, front matter), apply through the replica
 * (forward edit that keeps block IDs, metadata, trash), answer. It never reads a file and never touches a bridge, so the mirror runner and the external-editor runner share it unchanged.
 */
export class MirrorIncomingHandler {
  readonly stats: MirrorIncomingStats = { applied: 0, created: 0, trashed: 0, conflicts: 0, ignored: 0, refused: 0, retried: 0, warnings: 0 };

  constructor(protected readonly options: MirrorIncomingHandlerOptions) {}

  /** One event to one answer. Never throws. */
  async handle(event: DesktopMirrorIncomingEvent): Promise<DesktopMirrorIncomingResult> {
    const eventId = event.eventId;
    try {
      const replica = this.options.replica();
      if (replica === undefined) return this.retry(eventId);
      const plan = await this.plan(replica, event);
      return await this.execute(replica, eventId, plan);
    } catch {
      return this.retry(eventId);
    }
  }

  private retry(eventId: string): DesktopMirrorIncomingResult { this.stats.retried += 1; return { eventId, outcome: 'retry' }; }

  private async plan(replica: IncomingReplica, event: DesktopMirrorIncomingEvent): Promise<IncomingPlan> {
    const item: IncomingItem | null = event.itemId === null ? null : await this.loadItem(replica, event.itemId);
    const needsBody = (event.kind === 'changed' || event.kind === 'renamed') && item !== null && event.fileText !== null;
    const docBody = needsBody && item !== null ? await this.options.docs.readBody(item.id) : null;
    const collections: IncomingCollection[] = event.kind === 'gone' ? [] : unwrap(await replica.listCollections({ includeTrashed: false })).map((c) => ({ id: c.id, name: c.name, parentId: c.parentId, kind: c.kind, trashed: c.trashedAt !== null }));
    const attachments = needsBody && item !== null ? unwrap(await replica.listAttachments({ itemId: item.id })).filter((a) => a.trashedAt === null).map((a) => ({ sha256: a.sha256, name: a.name })) : [];
    const ctx: IncomingContext = { item, docBody, collections, attachments, mergeText: this.options.mergeText };
    return planIncoming(event, ctx);
  }

  private async loadItem(replica: IncomingReplica, itemId: string): Promise<IncomingItem | null> {
    const row = unwrap(await replica.getItem({ itemId }));
    return row === null ? null : { id: row.id, type: row.type, title: row.title, tags: row.tags, collectionIds: row.collectionIds, trashed: row.trashedAt !== null };
  }

  private async execute(replica: IncomingReplica, eventId: string, plan: IncomingPlan): Promise<DesktopMirrorIncomingResult> {
    switch (plan.kind) {
      case 'ignore': this.stats.ignored += 1; return { eventId, outcome: 'ignored' };
      case 'refuse': this.stats.refused += 1; return { eventId, outcome: 'refused', reason: plan.reason };
      case 'conflict': this.stats.conflicts += 1; return { eventId, outcome: 'conflict', itemId: plan.itemId };
      case 'trash':
        if (!plan.alreadyTrashed) unwrap(await replica.trashItem({ itemId: plan.itemId }));
        this.stats.trashed += 1;
        return { eventId, outcome: 'trashed', itemId: plan.itemId };
      case 'apply': {
        if (plan.restore) unwrap(await replica.restoreItem({ itemId: plan.itemId }));
        if (plan.newBody !== null) await this.options.docs.applyBody(plan.itemId, plan.newBody, { trustBlockIds: plan.trustBlockIds });
        if (plan.patch !== null) unwrap(await replica.editItem({ itemId: plan.itemId, patch: plan.patch }));
        this.stats.applied += 1;
        if (plan.warning !== null || plan.notes.length > 0) this.stats.warnings += 1;
        return { eventId, outcome: 'applied', itemId: plan.itemId, base: plan.base, frontMatterRaw: plan.frontMatterRaw, ...(plan.warning === null ? {} : { warning: plan.warning }) };
      }
      case 'create': {
        const created = unwrap(await replica.createItem({ title: plan.title, tags: [...plan.tags], collectionIds: [...plan.collectionIds] }));
        try {
          await this.options.docs.applyBody(created.id, plan.body, { trustBlockIds: plan.trustBlockIds });
        } catch (error) {
          // An item with an empty body must never be journaled: the next outgoing write would put that emptiness over the user's file. It goes to the trash (recoverable) and the event is retried.
          await replica.trashItem({ itemId: created.id }).catch(() => undefined);
          throw error;
        }
        this.stats.created += 1;
        if (plan.warning !== null || plan.notes.length > 0) this.stats.warnings += 1;
        return { eventId, outcome: 'created', itemId: created.id, base: plan.base, frontMatterRaw: null, ...(plan.warning === null ? {} : { warning: plan.warning }) };
      }
    }
  }
}

export class MirrorIncomingRunner extends MirrorIncomingHandler {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly runnerOptions: MirrorIncomingRunnerOptions) { super(runnerOptions); }

  stop(): void { this.stopped = true; }

  /** Takes and handles events until main has none left. A call while a pass runs asks for one more pass and joins it. */
  pump(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running !== null) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          for (;;) {
            if (this.stopped) return;
            const taken = await this.runnerOptions.bridge.takeIncoming({ limit: this.runnerOptions.batch ?? 10 });
            if (!taken.ok || taken.result.events.length === 0) break;
            for (const event of taken.result.events) {
              if (this.stopped) return;
              const result = await this.handle(event);
              await this.runnerOptions.bridge.resolveIncoming(result).catch(() => undefined);
            }
          }
        } while (this.again && !this.stopped);
      } catch {
        // main is not answering: the next ping or timer pumps again
      } finally { this.running = null; }
    })();
    return this.running;
  }
}
