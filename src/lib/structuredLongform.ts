/**
 * Some clients publish a JSON object as long-form (kind 30023) content
 * instead of markdown — GrubSeal venue listings, for one:
 *
 *   {"name":"…","neighborhood":"…","city":"…","cuisine":["…"],
 *    "priceRange":"$$","photos":["…"],"description":"…","website":"#",…}
 *
 * These helpers turn that object into readable text or markdown so it never
 * reaches the page as raw JSON. Content that isn't a JSON object is left to
 * the normal markdown path (every helper returns null for it).
 */

type StructuredRecord = Record<string, unknown>;

function parseStructured(content: string): StructuredRecord | null {
  const trimmed = (content || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const data: unknown = JSON.parse(trimmed);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    return data as StructuredRecord;
  } catch {
    return null;
  }
}

function str(record: StructuredRecord, key: string): string {
  const value = record[key];
  return typeof value === 'string' ? value.trim() : '';
}

function list(record: StructuredRecord, key: string): string[] {
  const value = record[key];
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && !!v.trim()).map((v) => v.trim());
}

function httpUrl(value: string): string {
  return /^https?:\/\/\S+$/i.test(value) ? value : '';
}

function place(record: StructuredRecord): string {
  return (
    str(record, 'address') ||
    str(record, 'location') ||
    [str(record, 'neighborhood'), str(record, 'city')].filter(Boolean).join(', ')
  );
}

/** Filler some clients write when the author left the description blank. */
const PLACEHOLDER = /^(?:no (?:description|summary)(?: available| provided)?|n\/a|none)\.?$/i;

function descriptionOf(record: StructuredRecord): string {
  for (const key of ['summary', 'description', 'text', 'content']) {
    const value = str(record, key);
    if (value && !PLACEHOLDER.test(value)) return value;
  }
  return '';
}

/**
 * Readable text from JSON long-form content: its description, else its
 * location; '' when it has neither; null when the content isn't JSON.
 */
export function structuredContentText(content: string): string | null {
  const record = parseStructured(content);
  if (!record) return null;
  return descriptionOf(record) || place(record);
}

/** The content as readable text: structured text for JSON, otherwise unchanged. */
export function readableLongformText(content: string): string {
  return structuredContentText(content) ?? content ?? '';
}

/**
 * Markdown body for JSON long-form content, for the article page. Photos the
 * page already shows from the event's `image` tags are left out.
 */
export function structuredContentMarkdown(
  content: string,
  shownImages: string[] = []
): string | null {
  const record = parseStructured(content);
  if (!record) return null;

  const blocks: string[] = [];
  const description = descriptionOf(record);
  if (description) blocks.push(description);

  const details: string[] = [];
  const where = place(record);
  if (where) details.push(`- **Location:** ${where}`);
  const cuisine = list(record, 'cuisine');
  if (cuisine.length) details.push(`- **Cuisine:** ${cuisine.join(', ')}`);
  const price = str(record, 'priceRange') || str(record, 'price');
  if (price) details.push(`- **Price:** ${price}`);
  if (record.acceptsBtc === true) details.push('- **Accepts bitcoin**');
  const website = httpUrl(str(record, 'website'));
  if (website) details.push(`- **Website:** [${website.replace(/^https?:\/\//i, '')}](${website.replace(/\)/g, '%29')})`);
  if (details.length) blocks.push(details.join('\n'));

  const photos = [...list(record, 'photos'), ...list(record, 'photo')]
    .map(httpUrl)
    .filter((url, i, all) => url && !shownImages.includes(url) && all.indexOf(url) === i);
  for (const url of photos) blocks.push(`![](${url})`);

  const video = httpUrl(str(record, 'video'));
  if (video) blocks.push(video);

  return blocks.join('\n\n');
}
