// What a tree says of a page's text: a line, not the text. A tree is read
// to find where to look, by people's surfaces and by agents; a page's text
// is `getNode`'s to give.

// The longest summary a tree entry carries, in characters.
export const SUMMARY_MAX = 200

const ELLIPSIS = '…'

/**
 * A page in a line: the description its metadata declares (`description`),
 * as written, cut at SUMMARY_MAX; null for a page that declares none.
 * Nothing is made up from the page's text: a page without a summary shows
 * as one, for whoever writes it next to give it one.
 */
export function summaryOf (metadata) {
  const declared = typeof metadata?.description === 'string' ? metadata.description.replace(/\s+/g, ' ').trim() : ''
  if (!declared) return null
  return declared.length > SUMMARY_MAX ? declared.slice(0, SUMMARY_MAX - ELLIPSIS.length).trimEnd() + ELLIPSIS : declared
}
