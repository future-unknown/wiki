// What a tree says of a page's text: a line, not the text. A tree is read
// to find where to look, by people's surfaces and by agents; a page's text
// is `getNode`'s to give.

// The longest summary a tree entry carries, in characters.
export const SUMMARY_MAX = 200
// How much of a page's text is read to find its first prose.
export const SUMMARY_HEAD = 4000

const ELLIPSIS = '…'
const FENCE = /^(```|~~~)/
// A block that is not prose: a heading, list, table, quote, image or markup.
const NOT_PROSE = /^(#|[-*+] |\d+\. |\||>|!\[|<)/
const HEADING = /^#/

function plain (text) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .replace(/^([-*+] |\d+\. |>\s?|\|)/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function cut (text) {
  return text.length > SUMMARY_MAX ? text.slice(0, SUMMARY_MAX - ELLIPSIS.length).trimEnd() + ELLIPSIS : text
}

// The blocks of a page's text outside its code fences.
function blocks (content) {
  const found = []
  let fenced = false
  for (const block of content.split(/\n\s*\n/)) {
    const text = block.trim()
    if (!text) continue
    const fences = text.split('\n').filter((line) => FENCE.test(line.trim())).length
    if (fenced || fences > 0) {
      if (fences % 2 === 1) fenced = !fenced
      continue
    }
    found.push(text)
  }
  return found
}

/**
 * A page in a line: the description its metadata declares
 * (`description`), or its first paragraph of prose, or failing that its
 * first line that is not a heading; null for a page that says nothing.
 * Never longer than SUMMARY_MAX.
 */
export function summaryOf (metadata, content) {
  const declared = typeof metadata?.description === 'string' ? plain(metadata.description) : ''
  if (declared) return cut(declared)
  if (typeof content !== 'string' || content === '') return null
  const found = blocks(content)
  const prose = found.find((block) => !NOT_PROSE.test(block))
  if (prose && plain(prose)) return cut(plain(prose))
  for (const block of found) {
    for (const line of block.split('\n')) {
      const text = line.trim()
      if (!text || HEADING.test(text) || /^\|?[\s|:-]+\|?$/.test(text)) continue
      const said = plain(text)
      if (said) return cut(said)
    }
  }
  return null
}
