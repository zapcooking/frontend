/** The names and titles shown for the `nostr:` links in a notification's preview. */
import { isBlockedPubkey } from './blockedAccounts';
import { isBlockedLink } from './blockedLinks';

const PERSON = /nostr:((?:npub1|nprofile1)[a-z0-9]+)/gi;
const POST = /nostr:((?:nevent1|note1|naddr1)[a-z0-9]+)/gi;

export interface LinkedPost {
  id: string;
  pubkey: string;
  title: string;
}

export interface LinkNames {
  people: Record<string, string>;
  posts: Record<string, LinkedPost>;
  /** `$hiddenPosts`: what is hidden can change after a title was looked up. */
  hidden: ReadonlySet<string>;
}

const linksIn = (pattern: RegExp, text: string) => [
  ...new Set([...text.matchAll(pattern)].map((match) => match[1]))
];
export const peopleLinkedIn = (text: string): string[] => linksIn(PERSON, text);
export const postsLinkedIn = (text: string): string[] => linksIn(POST, text);

export function nameLinks(text: string, { people, posts, hidden }: LinkNames): string {
  const isHidden = (link: string, post: LinkedPost) =>
    hidden.has(post.id) || isBlockedPubkey(post.pubkey) || isBlockedLink(link, hidden);
  return text
    .replace(PERSON, (_match, link) => `@${people[link] || 'someone'}`)
    .replace(POST, (_match, link) => {
      const post = posts[link];
      if (post && !isHidden(link, post)) return `"${post.title}"`;
      return link.startsWith('naddr1') ? 'a recipe' : 'a post';
    });
}
