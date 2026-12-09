/** Default character cap applied to email bodies returned by the read tools. */
export const DEFAULT_BODY_CAP = 20_000;

export interface CappedBody {
  body: string;
  bodyTruncated: boolean;
  bodyOriginalLength: number;
}

/**
 * Cap an already-selected body to `cap` characters.
 *
 * Zero (or a negative value, which callers should reject earlier) means
 * unlimited. A body whose length equals the cap is returned untouched and is
 * not flagged as truncated.
 */
export function capBody(body: string, cap: number = DEFAULT_BODY_CAP): CappedBody {
  const bodyOriginalLength = body.length;
  const bodyTruncated = cap > 0 && bodyOriginalLength > cap;
  return {
    body: bodyTruncated ? body.slice(0, cap) : body,
    bodyTruncated,
    bodyOriginalLength,
  };
}
