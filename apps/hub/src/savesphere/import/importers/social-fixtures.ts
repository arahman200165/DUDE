import { zipSync } from 'fflate';

/**
 * Synthetic exports for the Instagram and TikTok importers (32-SS3, Milestone 916). Spec support only: production code never imports this file. Every name, address and message is invented; the shapes
 * follow what the two services' JSON downloads look like (see `instagram-saved.ts`, `instagram-messages.ts` and `tiktok-importer.ts` for the layouts each importer reads).
 */
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
const json = (value: unknown): Uint8Array => utf8(JSON.stringify(value));

/** Instagram writes UTF-8 bytes as Latin-1 characters; this is that damage. */
export const mojibake = (text: string): string => Buffer.from(text, 'utf8').toString('latin1');

const ROOT = 'instagram-fixture-user-2024-03-01-abc123';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export interface InstagramMessageInput {
  sender: string;
  at: number;
  content?: string;
  share?: { link: string; text?: string };
  photos?: string[];
  unsent?: boolean;
}

export function instagramMessage(m: InstagramMessageInput): Record<string, unknown> {
  return {
    sender_name: mojibake(m.sender), timestamp_ms: m.at,
    ...(m.content === undefined ? {} : { content: mojibake(m.content) }),
    ...(m.share === undefined ? {} : { share: { link: m.share.link, ...(m.share.text === undefined ? {} : { share_text: mojibake(m.share.text) }) } }),
    ...(m.photos === undefined ? {} : { photos: m.photos.map((uri) => ({ uri, creation_timestamp: Math.floor(m.at / 1000) })) }),
    ...(m.unsent === true ? { is_unsent: true } : {}), type: 'Generic',
  };
}

/** A thread file: messages are listed NEWEST first, like the export. */
export function instagramThreadFile(participants: string[], messages: InstagramMessageInput[], title = participants[1] ?? 'Chat'): Record<string, unknown> {
  const sorted = [...messages].sort((a, b) => b.at - a.at);
  return { participants: participants.map((name) => ({ name: mojibake(name) })), messages: sorted.map(instagramMessage), title: mojibake(title), is_still_participant: true, thread_path: 'inbox/x_1', magic_words: [] };
}

const T = 1_710_000_000_000;

/** The classic saved posts file (`string_list_data`). */
export const savedClassic = (): unknown => ({
  saved_saved_media: [
    { title: 'creator_one', string_list_data: [{ href: 'https://www.instagram.com/p/AAA111/?utm_source=ig_web_copy_link', timestamp: 1700000000 }] },
    { title: 'creator_two', string_list_data: [{ href: 'https://www.instagram.com/reel/BBB222/', timestamp: 1700000100 }] },
  ],
});

/** The `string_map_data` layout of the same file. */
export const savedMapForm = (): unknown => ({
  saved_saved_media: [
    { title: 'creator_one', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/p/AAA111/', timestamp: 1700000000 } } },
    { title: 'creator_two', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/reel/BBB222/', timestamp: 1700000100 } } },
  ],
});

/** The `label_values` layout of the newer exports: a list at the top, owner and collection as labels, a profile link next to the post. */
export const savedLabelForm = (): unknown => [
  { timestamp: 1700000000, media: [], label_values: [{ label: 'URL', value: 'https://www.instagram.com/p/AAA111/', href: 'https://www.instagram.com/p/AAA111/' }, { label: 'Owner', value: 'creator_one', href: 'https://www.instagram.com/creator_one/' }] },
  { timestamp: 1700000100, media: [], label_values: [{ label: 'URL', value: 'https://www.instagram.com/reel/BBB222/', href: 'https://www.instagram.com/reel/BBB222/' }, { label: 'Collection', value: 'Inspiration' }] },
];

export const savedCollections = (): unknown => ({
  saved_saved_collections: [
    { title: 'Collections', string_map_data: { Name: { value: 'Recipes' } } },
    { title: 'creator_two', string_map_data: { Name: { href: 'https://www.instagram.com/reel/BBB222/', value: 'creator_two', timestamp: 1700000500 } } },
    { title: 'creator_three', string_map_data: { Name: { href: 'https://www.instagram.com/p/CCC333/', value: 'creator_three', timestamp: 1700000600 } } },
  ],
});

/** The two-person thread across two files (`message_2` is the older). The owner writes first, the friend shares a reel and a post already saved, and a photo is in the zip while another is not. */
export function friendThreadFiles(edited = false): Record<string, Uint8Array> {
  const base = 'your_instagram_activity/messages/inbox/friend_1234567890';
  const people = ['Owner Example', 'Zoë Friend'];
  const older: InstagramMessageInput[] = [
    { sender: 'Owner Example', at: T, content: 'Hi Zoë! Café at 5? It’s on me — 5 € 🙂' },
    { sender: 'Zoë Friend', at: T + 60_000, content: 'Sure. See https://www.instagram.com/reel/DDD444/?igsh=abc and *this* # not a heading' },
  ];
  const newer: InstagramMessageInput[] = [
    { sender: 'Zoë Friend', at: T + 86_400_000, share: { link: 'https://www.instagram.com/reel/BBB222/', text: 'Look at this' } },
    { sender: 'Owner Example', at: T + 86_400_100, photos: [`${base}/photos/111.jpg`, `${base}/photos/missing.jpg`] },
    { sender: 'Zoë Friend', at: T + 86_400_200, content: 'Nice', unsent: false },
    ...(edited ? [{ sender: 'Owner Example', at: T + 172_800_000, content: 'One more thing' }] : []),
  ];
  return {
    [`${ROOT}/${base}/message_2.json`]: json(instagramThreadFile(people, older)),
    [`${ROOT}/${base}/message_1.json`]: json(instagramThreadFile(people, newer)),
    [`${ROOT}/${base}/photos/111.jpg`]: PNG,
  };
}

/** A group thread (three participants): skipped. */
export const groupThreadFiles = (): Record<string, Uint8Array> => ({
  [`${ROOT}/your_instagram_activity/messages/inbox/group_999/message_1.json`]: json(instagramThreadFile(['Owner Example', 'A', 'B'], [{ sender: 'A', at: T, content: 'hello all' }], 'The group')),
});

/** The zip of the fixture: saved posts (classic form) and collections, a two-person thread, a group thread and some unrelated files. */
export function instagramZip(edited = false): Uint8Array {
  return zipSync({
    [`${ROOT}/your_instagram_activity/saved/saved_posts.json`]: json(savedClassic()),
    [`${ROOT}/your_instagram_activity/saved/saved_collections.json`]: json(savedCollections()),
    ...friendThreadFiles(edited),
    ...groupThreadFiles(),
    [`${ROOT}/personal_information/personal_information.json`]: json({ profile_user: [] }),
    [`${ROOT}/your_instagram_activity/likes/liked_posts.json`]: json({ likes_media_likes: [] }),
  }, { level: 6 });
}

// ---- TikTok -----------------------------------------------------------------------------------------------------------------------------------------------

export const TIKTOK_VIDEO_1 = 'https://www.tiktokv.com/share/video/7000000000000000001/';
export const TIKTOK_VIDEO_2 = 'https://www.tiktok.com/@someone/video/7000000000000000002';
export const TIKTOK_SHORT = 'https://vm.tiktok.com/ZMabc123/';
export const TIKTOK_SHORT_2 = 'https://www.tiktok.com/t/ZTdef456/';

/** `user_data_tiktok.json` of the fixture. The edit adds the second video to the favorites. */
export function tiktokUserData(edited = false): unknown {
  return {
    Activity: {
      'Favorite Videos': {
        FavoriteVideoList: [
          { Date: '2024-01-02 03:04:05', Link: TIKTOK_VIDEO_1 },
          { Date: '2024-01-05 06:07:08', Link: TIKTOK_SHORT },
          ...(edited ? [{ Date: '2024-02-01 00:00:00', Link: TIKTOK_VIDEO_2 }] : []),
        ],
      },
      'Like List': { ItemFavoriteList: [{ Date: '2024-01-03 10:00:00', Link: TIKTOK_VIDEO_1 }, { Date: '2024-01-04 11:00:00', Link: TIKTOK_VIDEO_2 }] },
      'Favorite Collection': { FavoriteCollectionList: [{ Date: '2024-01-06 00:00:00', CollectionName: 'Funny', Link: 'https://www.tiktokv.com/share/video/7000000000000000003/' }] },
      Shopping: { 'Product Browsing History': [{ Date: '2024-01-07 00:00:00', Link: 'https://shop.example.test/item' }] },
      Comments: { Comments: { CommentsList: [{ Date: '2024-01-08 00:00:00', Comment: 'nice' }] } },
    },
  };
}

export const tiktokJson = (edited = false): Uint8Array => json(tiktokUserData(edited));

/** The same lists as separate files under `Activity/` in a zip (the other layout). */
export function tiktokZip(): Uint8Array {
  return zipSync({
    'Activity/Favorite Videos.json': json({ 'Favorite Videos': { FavoriteVideoList: [{ Date: '2024-01-02 03:04:05', Link: TIKTOK_VIDEO_1 }, { Date: '2024-01-09 00:00:00', Link: TIKTOK_SHORT_2 }] } }),
    'Activity/Like List.json': json({ 'Like List': { ItemFavoriteList: [{ Date: '2024-01-03 10:00:00', Link: TIKTOK_VIDEO_2 }] } }),
    'README.txt': utf8('not json'),
  }, { level: 6 });
}
