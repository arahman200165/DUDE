import type { HubClient } from '@dude/api-client';
import { createFetchHubTransport } from '../hub/fetch-hub-transport';
import { hubCsrf } from '../hub/hub-csrf';
import { mapSaveSphereError } from './savesphere-errors';
import type { SaveSpherePort } from './savesphere.port';

type ApiClientModule = typeof import('@dude/api-client');

export interface HubWebSaveSphereOptions {
  /** Loads `@dude/api-client`; lazy so builds that never reach a Hub do not carry it (the Hub web build swaps in the real loader). */
  readonly loadApiClient: () => Promise<ApiClientModule>;
  readonly fetch?: typeof fetch;
}

/**
 * Hub-web adapter: the shared Hub client over the same-origin fetch transport the Hub admin adapter uses. The owner's cookie session authenticates
 * (`auth` is always undefined) and every write carries the in-memory `X-DUDE-CSRF` token (`hubCsrf`, learned at boot and rotated by step-up), so there is no
 * credential handling here at all. Every failure leaves as a `SaveSphereError`. A failed client chunk load is not cached, so a retry loads it again.
 */
export function createHubWebSaveSphere(options: HubWebSaveSphereOptions): SaveSpherePort {
  const transport = createFetchHubTransport({ fetch: options.fetch, csrfToken: () => hubCsrf.get() });
  let clientPromise: Promise<HubClient> | undefined;

  const load = (): Promise<HubClient> =>
    (clientPromise ??= options.loadApiClient().then(
      (module) => module.createHubClient(transport, { clientProtocol: 1, minHubProtocol: 1 }),
      (error: unknown) => {
        clientPromise = undefined;
        throw error;
      },
    ));

  async function run<T>(call: (client: HubClient) => Promise<T>): Promise<T> {
    try {
      return await call(await load());
    } catch (error) {
      throw mapSaveSphereError(error);
    }
  }

  return {
    kind: 'hub-web',
    available: true,
    listItems: (listOptions) => run((c) => c.saveSphereListItems(undefined, listOptions)),
    getItem: (id) => run((c) => c.saveSphereGetItem(undefined, id)),
    createItem: (body) => run((c) => c.saveSphereCreateItem(undefined, body)),
    updateItem: (id, body) => run((c) => c.saveSphereUpdateItem(undefined, id, body)),
    trashItem: (id) => run((c) => c.saveSphereTrashItem(undefined, id)),
    restoreItem: (id) => run((c) => c.saveSphereRestoreItem(undefined, id)),
    resolveReview: (id) => run((c) => c.saveSphereResolveItemReview(undefined, id)),
    listNeedsReview: (page) => run((c) => c.saveSphereListNeedsReview(undefined, page)),
    collectionTree: () => run((c) => c.saveSphereCollectionTree(undefined)),
    listTags: () => run((c) => c.saveSphereListTags(undefined)),
    listLinks: (id) => run((c) => c.saveSphereListItemLinks(undefined, id)),
    listBacklinks: (id, query) => run((c) => c.saveSphereListBacklinks(undefined, id, query)),
    listAttachments: (id, listOptions) => run((c) => c.saveSphereListAttachments(undefined, id, listOptions)),
  };
}
