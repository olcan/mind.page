import { expect, test } from '@playwright/test'

import _ from 'lodash'

// parseTags (util.js: the app's own parser, which the labeled texts below are read back with) reads
// the browser globals `_` (lodash) and `window._shortcut_hosts` at call time; stub both before the calls
;(globalThis as any)._ = _
;(globalThis as any).window = { _shortcut_hosts: [] }

// @ts-expect-error util.js is plain js (the app's client lib) without a declaration file
import { parseLabel, parseTags } from '../../src/util.js'
import { freeChildSuffix, freeName, labeledText, nameLabel, nameRefusal } from '../../src/item_name.js'
import { Lineage, prefixOf, resolveTag, type Facts } from '../../src/lineage.js'

// naming an unnamed item from the MindBox (src/item_name.ts): the typed name as a label, the names
// refused, the name offered, and where the label goes in the item's text

const INVALID = 'Invalid name: expected a visible absolute tag like `#name` (the `#` is optional).'

test('the typed name is a label with or without its #, as written', () => {
  expect(['0', '#0', 'thread_0', '#thread_0', '  Plan/B ', '', '##x'].map(nameLabel)).toEqual(['#0', '#0', '#thread_0', '#thread_0', '#Plan/B', '#', '##x'])
})

test('a name is accepted when it is one visible absolute tag that labels no item', () => {
  const labels = ['#thread_1', '#plan/b', '#taken']
  for (const label of ['#0', '#152', '#thread_0', '#thread', '#plan', '#plan/b/0', '#take', '#θ-1', '#Plan/C']) expect(nameRefusal(label, labels), label).toBe('')
})

test('a name that is no tag of the app syntax, a hidden or a relative one, or one ending in a slash is refused', () => {
  for (const label of ['#', '#a b', '#a.b', '#a,b', '##x', '#a#b', '#_hidden', '#/relative', '#plan/', ''])
    expect(nameRefusal(label, []), label).toBe(INVALID)
})

test('a name that labels an item already is refused, without case, and named as typed', () => {
  expect(nameRefusal('#taken', ['#thread_1', '#taken'])).toBe('An item is already labeled `#taken`.')
  expect(nameRefusal('#Taken', ['#taken'])).toBe('An item is already labeled `#Taken`.')
  expect(nameRefusal('#taken', ['#TAKEN'])).toBe('An item is already labeled `#taken`.')
  expect(nameRefusal('#plan/b', ['#plan/b'])).toBe('An item is already labeled `#plan/b`.')
})

test('the label of log items is refused: the app never names an item by it', () => {
  for (const label of ['#log', '#LOG']) expect(nameRefusal(label, []), label).toBe('`#log` is reserved for log items.')
  expect(nameRefusal('#log/a', [])).toBe('') // nested under it: an ordinary label
})

test('a zero-width space in the typed name is dropped before the name is checked, as a save drops it from an item text: the name is refused or accepted as the label the item would get', () => {
  // the tag grammar allows the character in a tag and a save removes it from the text, so each of
  // these was checked as one label and stored as another: a taken one, #log, and one the creation
  // of the child then looked up as typed and missed
  const ZWSP = '\u200B'
  const named = (typed: string, labels: string[]) => [nameLabel(typed), nameRefusal(nameLabel(typed), labels)]
  expect([named(`ta${ZWSP}ken`, ['#taken']), named(`lo${ZWSP}g`, []), named(`brand${ZWSP}new`, ['#brand', '#new'])]).toEqual([
    ['#taken', 'An item is already labeled `#taken`.'],
    ['#log', '`#log` is reserved for log items.'],
    ['#brandnew', ''],
  ])
})

test('the offered name is <n> with the smallest n from 0 that labels no item and has no label nested under it, bare or under thread_', () => {
  // each offer is a name the dialog would accept as it stands
  const offers = (labels: string[], expected: string) => {
    expect(freeName(labels), `${labels.length} labels`).toBe(expected)
    expect(nameRefusal(nameLabel(expected), labels), expected).toBe('')
  }
  offers([], '0')
  offers(['#other', '#thread', '#thread/0'], '0')
  offers(['#0'], '1')
  offers(['#1', '#2'], '0') // the smallest free one, whatever comes after
  offers(['#0', '#1', '#3'], '2') // smallest free number where there is a gap
  offers(Array.from({ length: 11 }, (_, n) => `#${n}`), '11') // by number, not by text
  // former thread_ prefix still counts as taken, alone or mixed with bare numbers
  offers(['#thread_0'], '1')
  offers(['#Thread_0'], '1') // without case
  offers(['#thread_1', '#thread_2'], '0') // smallest free from 0 even with old-style threads above
  offers(['#thread_0', '#1', '#thread_2'], '3') // mixed old and new
  offers(['#0', '#thread_1', '#3'], '2') // gap with old and new mixed
  offers(Array.from({ length: 152 }, (_, n) => `#thread_${n}`), '152') // old threads up to thread_151
  // nested labels under each form hold their parent's number
  offers(['#0/0', '#1/a/b'], '2')
  offers(['#thread_0/0', '#thread_1/a/b'], '2')
  offers(['#0/0', '#thread_1/0'], '2')
  // owner's date labels (#2026/12/16, no #2026 item): bare number with nested labels stays skipped
  offers([...Array.from({ length: 2026 }, (_, n) => `#${n}`), '#2026/12/16'], '2027')
  // look-alikes hold nothing: leading zeroes, suffixes, nested or prefixed names
  offers(['#00', '#0x', '#0_a', '#my/0', '#x0', '#thread_00', '#thread_0x', '#thread_0_a', '#thread_', '#my/thread_0', '#xthread_0'], '0')
})

test('the label is put in front of the text, where the app reads an item label', () => {
  // the label the app reads afterwards (parseLabel, as /_install reads one), and the text after it untouched
  const labeled = (text: string, expected: string, label = '#thread_0') => {
    const result = labeledText(text, label)
    expect(result, text).toBe(expected)
    expect(parseLabel(result, true /* keep_case */), text).toBe(label)
    expect(result.slice(label.length + 1), text).toBe(text)
  }
  // on the first line when it starts with a tag (as the owner writes it by hand) or with a letter
  labeled('#todo [working] fix the cache\nmore', '#152 #todo [working] fix the cache\nmore', '#152')
  labeled('#todo [working] fix the cache\nmore', '#thread_0 #todo [working] fix the cache\nmore')
  labeled('#_pin/dot #shared a shared label', '#thread_0 #_pin/dot #shared a shared label')
  labeled('plain words\nmore', '#Plan/B plain words\nmore', '#Plan/B')
  labeled('Élan, then θ', '#thread_0 Élan, then θ')
  // on a line of its own when a prefix would change what the first line is, or it is no text at all
  for (const text of [
    '```js\nlet a = 1 // #in_code\n```',
    '    #in_code on an indented code line',
    '# A heading',
    '#!not a tag',
    '- a list item\n- another',
    '1. a numbered item',
    '> a quote',
    '| a | table |\n|---|---|',
    '<div class="x">html</div>',
    '<<macro()>> and text',
    '<!-- a comment -->',
    '$`x^2`$ math',
    '*emphasis* first',
    '42 is no letter',
    '\n#todo after an empty line',
    '',
  ])
    labeled(text, '#thread_0\n' + text)
  // why: joined to a fence's line, the label would open the block to the index
  const block = '```js\nlet a = 1 // #in_code\n```'
  expect(parseTags(labeledText(block, '#thread_0')).raw).toEqual(['#thread_0'])
  expect(parseTags('#thread_0 ' + block).raw).toEqual(['#thread_0', '#in_code'])
})

test('freeChildSuffix reserves exact children and surviving descendants case-insensitively at segment boundaries, duplicates included', () => {
  expect(freeChildSuffix('#map/diagram', [])).toBe(0)
  expect(freeChildSuffix('#map/diagram', ['#map/diagram/0'])).toBe(1)
  expect(freeChildSuffix('#map/diagram', ['#map/diagram/0', '#map/diagram/2'])).toBe(1)
  expect(freeChildSuffix('#map/diagram', Array.from({ length: 11 }, (_, n) => `#map/diagram/${n}`))).toBe(11)
  // surviving descendant when /0 itself was deleted (B1)
  expect(freeChildSuffix('#map/diagram', ['#map/diagram', '#map/diagram/0/agent'])).toBe(1)
  // case-insensitive parent and descendant, deep nesting, duplicate labels
  expect(freeChildSuffix('#Map/Diagram', ['#map/diagram', '#MAP/DIAGRAM/0/Agent'])).toBe(1)
  expect(freeChildSuffix('#map/diagram', ['#map/diagram/0/a/b/c', '#map/diagram/1/x'])).toBe(2)
  expect(freeChildSuffix('#map/diagram', ['#map/diagram/0/agent', '#map/diagram/0/agent'])).toBe(1)
  // segment-boundary look-alikes do NOT reserve 0
  expect(
    freeChildSuffix('#map/diagram', [
      '#map/diagram',
      '#map/diagram/00',
      '#map/diagram/00/note',
      '#map/diagram/01/note',
      '#map/diagram/0x',
      '#map/diagram/0_a',
      '#map/diagram2/0',
      '#map/diagram_0/0/agent',
      '#map/diagram/a/0',
    ]),
  ).toBe(0)
  // hostile label characters (regex metacharacters) match literally
  expect(freeChildSuffix('#map/a\\b/$name·x', ['#map/a\\b/$name·x', '#map/a\\b/$name·x/0/note'])).toBe(1)
})

test('B1: deleting #map/diagram/0 while #map/diagram/0/agent survives allocates /1, keeps note plain, keeps deletion set empty, and Tell on kept note names kept note', () => {
  const ALIASES: Record<string, string> = { '#autodep': '#features/_autodep' }
  const makeFacts = (id: string, line: string): Facts => {
    const raw = (line.toLowerCase().match(/#[^\s#]+/g) ?? []).filter(t => t != '#')
    const label = raw.find(t => !t.startsWith('#_')) ?? ''
    const hidden = raw.filter(t => t.startsWith('#_')).map(t => '#' + t.slice(2))
    const resolved = (tags: string[]) => tags.map(t => resolveTag(label, t)).filter((t): t is string => t !== undefined)
    const tagsHidden = resolved(hidden)
    const tagsHiddenAlt = Array.from(new Set(resolved(hidden.concat(hidden.flatMap(t => (ALIASES[t] ? [ALIASES[t]] : []))))))
    return { id, label, tagsHidden, tagsHiddenAlt, carrier: raw.includes('#_autodep') }
  }

  // Initial notebook after deleting #map/diagram/0 alone, leaving plain #map/diagram/0/agent
  const items: Facts[] = [
    makeFacts('chat', '#chat #_autodep'),
    makeFacts('cv', '#chat/vault #_agent/vault'),
    makeFacts('diag', '#map/diagram'),
    makeFacts('kept', '#map/diagram/0/agent'),
  ]
  const n = freeChildSuffix('#map/diagram', items.map(i => i.label))
  expect(n, 'new child skips /0 because /0/agent survives').toBe(1)
  const newChatLabel = `#map/diagram/${n}`
  items.push(makeFacts('newchat', `${newChatLabel} #_chat/vault #_autodep`))

  const lin1 = new Lineage(items)
  // Kept note stays plain (not a chat, does not adopt or depend on new chat or #chat)
  expect(lin1.get('kept')).toMatchObject({ chat: false, adopts: false, deps: [] })
  // Deletion set of the new chat (chat items inheriting its transcript) does not hold the kept note
  const inheriting = items.filter(i => i.id !== 'newchat' && lin1.get(i.id).chat && lin1.get(i.id).deps.includes('newchat'))
  expect(inheriting.map(i => i.id), 'deletion set of new chat excludes kept note').toEqual([])

  // Next Tell on the kept note creates a standalone chat under #map/diagram/0/agent
  const keptN = freeChildSuffix('#map/diagram/0/agent', items.map(i => i.label))
  expect(keptN).toBe(0)
  const tellLabel = `#map/diagram/0/agent/${keptN}`
  items.push(makeFacts('tell_kept', `${tellLabel} #_chat/vault #_autodep`))
  const lin2 = new Lineage(items)
  const tellDerived = lin2.get('tell_kept')
  expect(tellDerived.chat).toBe(true)
  expect(tellDerived.deps, 'Tell on kept note depends on #chat and #chat/vault, not #map/diagram/1 or kept note').toEqual(['chat', 'cv'])
  // Bridge Parent Item takes immediate label-prefix parent of first chat link directly under #chat/vault
  const chatDeps = tellDerived.deps.filter(id => id !== 'chat' && id !== 'cv' && lin2.get(id).chat)
  const firstChatId = chatDeps[0] ?? 'tell_kept'
  const firstChatLabel = items.find(i => i.id === firstChatId)!.label
  expect(prefixOf(firstChatLabel), 'Tell on kept note names kept note as its parent, not #map/diagram').toBe('#map/diagram/0/agent')
})
