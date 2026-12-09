/** Raw Web Share Target parameters, exactly as the OS sent them. */
export interface ShareParams {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly url?: string | undefined;
}

export interface ParsedShare {
  /** The content to send: shared text and URL combined, never empty. */
  readonly text: string;
  /** Page title when it adds information beyond the text. */
  readonly title?: string;
}

/**
 * Reads `title`, `text` and `url` from a query string without any JSON
 * coercion: a shared `{"a":1}` or `42` must reach the inbox byte for byte.
 */
export function readShareParams(search: string | URLSearchParams): ShareParams {
  const params = typeof search === "string" ? new URLSearchParams(search) : search;
  const pick = (name: string) => params.get(name) ?? undefined;
  return { title: pick("title"), text: pick("text"), url: pick("url") };
}

const present = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

/**
 * Merges the three share fields into one inbox payload.
 *
 * Android Chrome often puts the page URL inside `text` and leaves `url` empty,
 * so the URL is appended only when `text` does not already contain it. When
 * only a title was shared, the title becomes the text. Returns `null` when
 * nothing usable was shared.
 */
export function parseShareParams(params: ShareParams): ParsedShare | null {
  const title = present(params.title);
  const text = present(params.text);
  const url = present(params.url);

  let body: string | undefined;
  if (text !== undefined && url !== undefined) {
    body = text.includes(url) ? text : `${text}\n${url}`;
  } else {
    body = text ?? url;
  }

  if (body === undefined) {
    return title === undefined ? null : { text: title };
  }
  // A title that only repeats the body adds nothing.
  return title === undefined || title === body ? { text: body } : { text: body, title };
}
