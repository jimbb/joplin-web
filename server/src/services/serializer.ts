import { JoplinItemType, RawJoplinItem } from '../types/index.js';

/**
 * Deserializes raw Joplin sync-target text content into a structured RawJoplinItem object.
 *
 * According to the Joplin specification, parsing reads from the bottom up:
 * 1. Collects `key: value` property pairs starting from the last line.
 * 2. Stops at the first blank line encountered.
 * 3. The lines above that blank line represent the body section:
 *    - First line is title
 *    - Next blank line is skipped
 *    - Remaining lines are the markdown body (for notes, type_ = 1)
 *
 * @param rawContent Raw text content from Joplin Server item
 * @param defaultId Optional fallback ID (e.g. from filename "<id>.md") if 'id' property is blank
 * @returns Parsed RawJoplinItem
 */
export function deserialize(rawContent: string, defaultId?: string): RawJoplinItem {
  if (typeof rawContent !== 'string') {
    throw new Error('Cannot deserialize non-string content');
  }

  // Like Joplin's BaseItem.unserialize, split on "\n" only: a "\r" inside the body (CRLF line
  // endings, e.g. text pasted from Windows apps) is part of the note text and must survive a
  // round trip. Property lines are trimmed below, so a trailing "\r" there is harmless.
  const lines = rawContent.split('\n');
  // Collected bottom-up, then stored top-down below, so properties keep their order on a
  // round trip (Joplin itself does not depend on the order)
  const parsedProps: Array<[string, string]> = [];
  let bodyLines: string[] = [];

  // Parse from bottom up
  for (let i = lines.length - 1; i >= 0; i--) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // The properties section is separated from the body section by a blank line
    if (trimmed === '') {
      bodyLines = lines.slice(0, i);
      break;
    }

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx >= 0) {
      const key = rawLine.slice(0, colonIdx).trim();
      let value = rawLine.slice(colonIdx + 1).trim();

      // Unescape escaped newlines and carriage returns in property values
      value = value
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\\n/g, '\\n')
        .replace(/\\\r/g, '\\r');

      parsedProps.push([key, value]);
    }
  }

  // For a duplicated key the topmost line wins, as in Joplin's bottom-up parser
  const properties: Record<string, string> = {};
  for (let i = parsedProps.length - 1; i >= 0; i--) {
    const [key, value] = parsedProps[i];
    if (!(key in properties)) properties[key] = value;
  }

  // Parse type_
  const type_ = properties.type_ ? parseInt(properties.type_, 10) : JoplinItemType.Note;

  // Extract title and body from bodyLines
  let title = '';
  let body = '';

  if (bodyLines.length > 0) {
    title = bodyLines[0];

    // If there is more content after title, skip blank separator line if present.
    // A lone "\r" also counts: Joplin drops the second line as the separator.
    if (bodyLines.length > 1) {
      if (bodyLines[1] === '' || bodyLines[1] === '\r') {
        body = bodyLines.slice(2).join('\n');
      } else {
        body = bodyLines.slice(1).join('\n');
      }
    }
  }

  // Fallback to title in properties if empty in body section
  if (!title && properties.title) {
    title = properties.title;
  }

  // Only notes (type_ = 1) have a body in Joplin
  if (type_ !== JoplinItemType.Note) {
    body = '';
  }

  // Resolve ID
  let id = properties.id || '';
  if (!id && defaultId) {
    id = defaultId.replace(/\.md$/i, '');
  }

  // Parse timestamps (ISO strings or numeric timestamps)
  const parseTimestamp = (val?: string): number => {
    if (!val || val === '0') return 0;
    const num = Number(val);
    if (!isNaN(num)) return num;
    const parsed = Date.parse(val);
    return isNaN(parsed) ? 0 : parsed;
  };

  const rawCreatedTime = parseTimestamp(properties.created_time);
  const rawUpdatedTime = parseTimestamp(properties.updated_time);
  const rawUserCreatedTime = parseTimestamp(properties.user_created_time);
  const rawUserUpdatedTime = parseTimestamp(properties.user_updated_time);

  const createdTime = rawCreatedTime || rawUserCreatedTime;
  const updatedTime = rawUpdatedTime || rawUserUpdatedTime;
  const userCreatedTime = rawUserCreatedTime || rawCreatedTime;
  const userUpdatedTime = rawUserUpdatedTime || rawUpdatedTime;

  const parentId = properties.parent_id || '';
  const deletedTime = parseTimestamp(properties.deleted_time);
  const isTodo = properties.is_todo === '1';
  const todoCompleted = properties.todo_completed ? Number(properties.todo_completed) : 0;
  const todoDue = properties.todo_due ? Number(properties.todo_due) : 0;

  return {
    id,
    type_,
    title,
    body,
    parentId,
    createdTime,
    updatedTime,
    userCreatedTime,
    userUpdatedTime,
    deletedTime,
    isTodo,
    todoCompleted,
    todoDue,
    properties,
  };
}

/**
 * Serializes an item back into Joplin's sync-target text format.
 * Format: title + '\n\n' + body + '\n\n' + properties joined by '\n'
 *
 * @param item Item to serialize
 * @returns Raw serialized string ready for Joplin Server
 */
export function serialize(item: {
  type_: number;
  id?: string;
  title?: string;
  body?: string;
  parentId?: string;
  parent_id?: string;
  createdTime?: number | string;
  updatedTime?: number | string;
  userCreatedTime?: number | string;
  userUpdatedTime?: number | string;
  created_time?: number | string;
  updated_time?: number | string;
  user_created_time?: number | string;
  user_updated_time?: number | string;
  isTodo?: boolean;
  is_todo?: number | boolean;
  todoDue?: number;
  todo_due?: number;
  todoCompleted?: number;
  todo_completed?: number;
  properties?: Record<string, any>;
  [key: string]: any;
}): string {
  const props: Record<string, string> = {
    ...(item.properties || {}),
  };

  if (item.id !== undefined) props.id = item.id;
  const parentId = item.parentId ?? item.parent_id;
  if (parentId !== undefined) props.parent_id = parentId;

  const formatDate = (val: any): string => {
    if (!val) return '';
    if (typeof val === 'string' && val.includes('T')) return val;
    const num = Number(val);
    if (!isNaN(num) && num > 0) {
      return new Date(num).toISOString();
    }
    return '';
  };

  const createdTime = item.created_time ?? item.createdTime;
  if (createdTime !== undefined) props.created_time = formatDate(createdTime);

  const updatedTime = item.updated_time ?? item.updatedTime;
  if (updatedTime !== undefined) props.updated_time = formatDate(updatedTime);

  const userCreatedTime = item.user_created_time ?? item.userCreatedTime ?? createdTime;
  if (userCreatedTime !== undefined) props.user_created_time = formatDate(userCreatedTime);

  const userUpdatedTime = item.user_updated_time ?? item.userUpdatedTime ?? updatedTime;
  if (userUpdatedTime !== undefined) props.user_updated_time = formatDate(userUpdatedTime);

  if (item.isTodo !== undefined || item.is_todo !== undefined) {
    props.is_todo = (item.isTodo || item.is_todo === 1 || item.is_todo === true) ? '1' : '0';
  }
  if (item.todoDue !== undefined || item.todo_due !== undefined) {
    props.todo_due = String(item.todoDue ?? item.todo_due ?? 0);
  }
  if (item.todoCompleted !== undefined || item.todo_completed !== undefined) {
    props.todo_completed = String(item.todoCompleted ?? item.todo_completed ?? 0);
  }

  props.type_ = String(item.type_);

  // Format properties section
  const propLines: string[] = [];
  for (const [key, val] of Object.entries(props)) {
    if (key === 'title' || key === 'body') continue;
    let strVal = val === null || val === undefined ? '' : String(val);
    // Escape newlines in property values
    strVal = strVal
      .replace(/\\n/g, '\\\\n')
      .replace(/\\r/g, '\\\\r')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');
    propLines.push(`${key}: ${strVal}`);
  }

  // Mirrors Joplin's BaseItem.serialize: the title line is always written for items that have
  // one (even when empty), otherwise a note body would be read back as its title.
  const sections: string[] = [];
  if (typeof item.title === 'string') {
    // Only a line feed would break the format; a stray "\r" is written back as-is, like Joplin does
    sections.push(
      item.title.includes('\n')
        ? item.title.replace(/\r+(?:\n[\r\n]*)?|\n[\r\n]*/g, (m) => (m.includes('\n') ? ' ' : m))
        : item.title
    );
  }
  if (item.body && item.type_ === JoplinItemType.Note) {
    sections.push(item.body);
  }
  if (propLines.length > 0) {
    sections.push(propLines.join('\n'));
  }

  return sections.join('\n\n');
}

const COLLAPSE_WS_RE = /(?:[\t\n\r\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]| {2,})\s*/g;
const MULTI_SPACE_RE = / {2,}/g;

function collapseWhitespace(text: string): string {
  let out = text.replace(COLLAPSE_WS_RE, ' ');
  if (out.includes('  ')) out = out.replace(MULTI_SPACE_RE, ' ');
  return out.trim();
}

/**
 * Replaces Markdown images (`![alt](url)`) or links (`[label](url)`) in a single linear scan,
 * avoiding quadratic regex backtracking on inputs with many unmatched `[` or `(`.
 */
export function replaceMarkdownLinks(
  text: string,
  options: { images: boolean; keepLabel: boolean; allowEmptyLabel?: boolean }
): string {
  const needle = options.images ? '![' : '[';
  const allowEmpty = options.allowEmptyLabel ?? options.images;
  let out = '';
  let lastCopied = 0;
  let nextCloseBracket = -1;
  let pos = 0;

  while (pos < text.length) {
    const open = text.indexOf(needle, pos);
    if (open === -1) break;
    const labelStart = open + needle.length;
    if (nextCloseBracket < labelStart) {
      nextCloseBracket = text.indexOf(']', labelStart);
      if (nextCloseBracket === -1) break;
    }
    if ((allowEmpty || nextCloseBracket > labelStart) && text[nextCloseBracket + 1] === '(') {
      const closeParen = text.indexOf(')', nextCloseBracket + 2);
      if (closeParen === -1) break;
      out += text.slice(lastCopied, open);
      if (options.keepLabel) {
        out += text.slice(labelStart, nextCloseBracket);
      }
      lastCopied = closeParen + 1;
      pos = lastCopied;
    } else {
      pos = labelStart;
    }
  }

  return lastCopied === 0 ? text : out + text.slice(lastCopied);
}

/**
 * Strips markdown markup to create a clean plaintext preview snippet.
 * Truncates to maxChars (default 150) and appends ellipsis if truncated.
 *
 * @param markdown Input markdown string
 * @param maxChars Maximum character length of preview
 * @returns Clean plaintext snippet
 */
export function stripMarkdown(markdown?: string, maxChars = 150): string {
  if (!markdown) return '';

  let text = markdown;
  // Remove code blocks and inline code
  if (text.includes('`')) {
    if (text.includes('```')) text = text.replace(/```[\s\S]*?```/g, '');
    text = text.replace(/`([^`]+)`/g, '$1');
  }
  // Remove images and replace links with label text
  if (text.includes('[')) {
    if (text.includes('![')) text = replaceMarkdownLinks(text, { images: true, keepLabel: false });
    text = replaceMarkdownLinks(text, { images: false, keepLabel: true });
  }
  // Remove headings: # Heading
  if (text.includes('#')) text = text.replace(/^#{1,6}\s+/gm, '');
  // Remove blockquotes: > quote
  if (text.includes('>')) text = text.replace(/^>\s+/gm, '');
  // Remove horizontal rules, list markers, bold and italic formatting
  const hasStarOrUnderscore = text.includes('*') || text.includes('_');
  const hasDash = text.includes('-');
  if (hasDash || hasStarOrUnderscore) {
    text = text.replace(/^[-*_]{3,}[ \t]*$/gm, '');
  }
  if (hasDash || text.includes('*') || text.includes('+')) {
    text = text.replace(/^[\*\-+]\s+/gm, '');
  }
  if (text.includes('.')) {
    text = text.replace(/^\d+\.\s+/gm, '');
  }
  if (hasStarOrUnderscore) {
    text = text
      .replace(/(\*\*|__)(.*?)\1/g, '$2')
      .replace(/(\*|_)(.*?)\1/g, '$2');
  }
  // Remove strikethrough
  if (text.includes('~~')) text = text.replace(/~~(.*?)~~/g, '$1');
  // Remove table separator rows (| --- | :---: |) and the remaining cell pipes
  if (text.includes('|')) {
    text = text
      .replace(/^[ \t]*(?:\|[ \t]*)?(?::?-{3,}:?[ \t]*\|[ \t]*)+(?::?-+:?[ \t]*)?$/gm, '')
      .replace(/\|/g, ' ');
  }
  // Remove HTML tags
  if (text.includes('<')) text = text.replace(/<[^<>]+>/g, '');

  return truncatePreview(collapseWhitespace(text), maxChars);
}

/** Joplin's `markup_language` value for HTML notes (Markdown is 1) */
export const MARKUP_HTML = 2;

/**
 * Reads an item's `markup_language` property: 1 = Markdown (also when missing or unknown), 2 = HTML.
 *
 * @param properties Item properties as parsed by `deserialize`
 * @returns 1 or 2
 */
export function markupLanguageOf(properties: Record<string, string> | undefined): number {
  return properties?.markup_language === String(MARKUP_HTML) ? MARKUP_HTML : 1;
}

const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const STRIP_HTML_CONTAINER_RE = /<(?:script|style|head|title|noscript)\b/i;

/**
 * Strips HTML (e.g. a note saved with the Web Clipper) to a plaintext preview snippet: drops tags,
 * comments and the contents of script/style/head elements, decodes common entities.
 *
 * @param html Input HTML
 * @param maxChars Maximum character length of preview
 * @returns Clean plaintext snippet
 */
export function stripHtml(html?: string, maxChars = 150): string {
  if (!html) return '';
  let text = html;
  if (text.includes('<')) {
    if (text.includes('<!--')) {
      text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
    }
    if (STRIP_HTML_CONTAINER_RE.test(text)) {
      text = text.replace(/<(script|style|head|title|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ');
    }
    // Block-level tags separate words, inline ones (<b>, <a>, <span>…) don't
    text = text
      .replace(/<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|td|th|tr|ul)\b[^>]*>?/gi, ' ')
      .replace(/<\/?[a-zA-Z][^>]*>?/g, '');
  }
  if (text.includes('&')) {
    text = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      if (name[0] === '#') {
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return HTML_ENTITIES[name.toLowerCase()] ?? entity;
    });
  }
  return truncatePreview(collapseWhitespace(text), maxChars);
}

/**
 * Plaintext preview of a note body in its markup language (see `markupLanguageOf`).
 *
 * @param body Note body
 * @param markupLanguage 1 = Markdown, 2 = HTML
 * @param maxChars Maximum character length of preview
 */
export function notePreview(body: string | undefined, markupLanguage: number, maxChars = 150): string {
  return markupLanguage === MARKUP_HTML ? stripHtml(body, maxChars) : stripMarkdown(body, maxChars);
}

/** Cuts a preview to maxChars, at a word boundary when possible, and appends an ellipsis */
function truncatePreview(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }

  // Truncate at word boundary when possible
  const truncated = text.substring(0, maxChars);
  const lastSpace = truncated.lastIndexOf(' ');
  if (lastSpace > maxChars * 0.7) {
    return `${truncated.substring(0, lastSpace)}...`;
  }
  return `${truncated}...`;
}
