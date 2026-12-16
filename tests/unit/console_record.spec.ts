import { expect, test } from '@playwright/test'
import { performance } from 'node:perf_hooks'

import {
  MAX_CONSOLE_CIPHER_CHARS,
  createConsoleRecord,
  sanitizeText,
  type ConsoleKey,
} from '../../src/console_record.js'
import { decryptV1Text, decryptWithSecret, encryptV1Text, encryptWithSecret, importV1Key } from '../../src/crypto.js'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('sample keeps the latest 20 (evicting the oldest), cuts item to 40 chars, normalizes controls/surrogates, plain 4-key objects', () => {
  const rec = createConsoleRecord()
  for (let i = 0; i < 20; i++) {
    const item =
      i == 0 ? '#'.repeat(50) : i == 2 ? 'a\0b\nc\td\x1be' : i == 3 ? 'ok \u{1F600}' : null
    rec.push(100 + i, i % 2 == 0 ? 'warn' : 'error', item, `msg-${i}`, 'uid-1')
  }
  expect(rec.lines.length).toBe(20)
  expect(rec.lines[0].item).toBe('#'.repeat(40))
  expect(rec.lines[1].item).toBeNull()
  expect(rec.lines[2].item).toBe('a b c d e')
  expect(rec.lines[3].item).toBe('ok \u{1F600}')

  // 21st push evicts the oldest entry (msg-0), leaving msg-1..msg-20
  rec.push(120, 'warn', 'a'.repeat(39) + '\u{1F600}' + 'z', 'msg-20', 'uid-1')
  expect(rec.lines.length).toBe(20)
  expect(rec.lines.map(l => l.text)).toEqual(Array.from({ length: 20 }, (_, i) => `msg-${i + 1}`))
  expect(rec.lines[19].item).toBe('a'.repeat(39) + ' ')
  expect(/[\p{Cc}\p{Cs}]/u.test(rec.lines[19].item ?? '')).toBe(false)

  // Four more pushes keep the latest 20 (msg-5..msg-24)
  for (let i = 21; i < 25; i++) rec.push(100 + i, 'error', '#probe', `msg-${i}`, 'uid-1')
  expect(rec.lines.map(l => l.text)).toEqual(Array.from({ length: 20 }, (_, i) => `msg-${i + 5}`))
  for (const line of rec.lines) {
    expect(Object.getPrototypeOf(line)).toBe(Object.prototype)
    expect(Object.keys(line).sort()).toEqual(['item', 'level', 'text', 'time'])
  }
})

test('worst-case 20 lines (3-byte CJK and 200 NULs/40 NULs) encrypt under 24,000 chars in v1 and v0', async () => {
  const key = await importV1Key(new Uint8Array(32).fill(9))
  const v0Secret = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='

  // Case 1: 20 lines of 200 three-byte UTF-8 chars + 40 three-byte item chars
  const rec = createConsoleRecord()
  for (let i = 0; i < 20; i++) rec.push(1765820000000 + i, 'error', '名'.repeat(50), '中'.repeat(250), 'uid-1')
  expect(rec.lines.length).toBe(20)
  expect(rec.lines[0].item?.length).toBe(40)
  expect(rec.lines[0].text.length).toBe(200)
  const plain = JSON.stringify(rec.lines)
  const plainBytes = new TextEncoder().encode(plain).length
  const v1 = await encryptV1Text(plain, key)
  const v0 = await encryptWithSecret(plain, v0Secret)

  // Case 2: 20 lines of 200 NULs per text and 40 NULs per item (normalized to spaces, never 6-byte \u0000)
  const nulRec = createConsoleRecord()
  for (let i = 0; i < 20; i++) nulRec.push(1765820000000 + i, 'error', '\0'.repeat(40), '\0'.repeat(200), 'uid-1')
  expect(nulRec.lines[0].item).toBe(' '.repeat(40))
  expect(nulRec.lines[0].text).toBe(' '.repeat(200))
  const nulPlain = JSON.stringify(nulRec.lines)
  const nulBytes = new TextEncoder().encode(nulPlain).length
  const nulV1 = await encryptV1Text(nulPlain, key)
  const nulV0 = await encryptWithSecret(nulPlain, v0Secret)
  console.log(
    `WORST_CASE_SIZES cjkBytes=${plainBytes} cjkV1=${v1.length} cjkV0=${v0.length} nulBytes=${nulBytes} nulV1=${nulV1.length} nulV0=${nulV0.length}`
  )

  expect(v1.length).toBeLessThan(MAX_CONSOLE_CIPHER_CHARS)
  expect(v0.length).toBeLessThan(MAX_CONSOLE_CIPHER_CHARS)
  expect(nulV1.length).toBeLessThan(MAX_CONSOLE_CIPHER_CHARS)
  expect(nulV0.length).toBeLessThan(MAX_CONSOLE_CIPHER_CHARS)
  expect(JSON.parse(await decryptV1Text(v1, key))).toEqual(rec.lines)
  expect(JSON.parse(await decryptWithSecret(v0, v0Secret))).toEqual(rec.lines)
  expect(JSON.parse(await decryptV1Text(nulV1, key))).toEqual(nulRec.lines)
  expect(JSON.parse(await decryptWithSecret(nulV0, v0Secret))).toEqual(nulRec.lines)

  // Final cipher length guard still refuses anything above MAX_CONSOLE_CIPHER_CHARS
  const k: ConsoleKey = { uid: 'uid-1', v1: true, gen: 1, slot: {} }
  const oversized = await rec.prepare(
    () => k,
    async () => 'x'.repeat(MAX_CONSOLE_CIPHER_CHARS + 1)
  )
  expect(oversized).toBeNull()
})

test('sanitizeText strips scheme, no-scheme and Markdown-link queries and userinfo, normalizes controls/surrogates, keeps prose ? and child tags', () => {
  const splitStraddle = 'r'.repeat(181) + ' '
  const splitAfter200 = 'q'.repeat(187) + ' '
  // Address + query padded to 1,998 units, then a space (unit 1998) and an emoji starting at unit 1999:
  // slice(0, 2000) splits the surrogate pair before query removal shrinks the string under 200 units.
  const paddedAddr = 'https://a.test/p?' + 'x'.repeat(1998 - 'https://a.test/p?'.length)
  expect(paddedAddr.length).toBe(1998)
  const splitAt2000 = `${paddedAddr} \u{1F600}`

  const cases: [string, string][] = [
    ['[why?](https://example.test/a?lang=fr)', '[why?](https://example.test/a'],
    ['[#item](https://example.test/a?lang=fr)', '[#item](https://example.test/a'],
    ['[#item](/search?lang=fr)', '[#item](/search'],
    ['why?https://a.test/p?key=FAKE_INNER end', 'why?https://a.test/p end'],
    ['got 404/500? and #vault/sub?', 'got 404/500? and #vault/sub?'],
    ['ok \u{1F600} done', 'ok \u{1F600} done'],
    ['a\0b\nc\td\x1be', 'a b c d e'],
    [splitAt2000, 'https://a.test/p  '],
    ['//example.test/a?lang=fr', '//example.test/a'],
    ['/search?lang=fr', '/search'],
    ['see //example.test/a?lang=fr and /search?lang=fr#top ok?', 'see //example.test/a and /search ok?'],
    ['path/to/res?token=FAKE_REL#sec done', 'path/to/res done'],
    ['https://user:pass@example.test/p?k=FAKE_USERINFO#f', 'https://example.test/p'],
    ['//alice:s3cr3t@example.test/a?lang=fr', '//example.test/a'],
    ['https://example.test/path/@handle/post?q=FAKE', 'https://example.test/path/@handle/post'],
    ['https://example.test/p email@domain.com', 'https://example.test/p email@domain.com'],
    ['is this ok? yes, really?', 'is this ok? yes, really?'],
    ['failed to load #vault/sub? check #map/a/b', 'failed to load #vault/sub? check #map/a/b'],
    ['hit https://api.example.test/v1?key=FAKE_QUERY&mode=1 done', 'hit https://api.example.test/v1 done'],
    ['frag https://api.example.test/v2#token=FAKE_FRAG&x=1 done', 'frag https://api.example.test/v2 done'],
    ['two https://a.test/1?key=FAKE_1 mid https://b.test/2#key=FAKE_2 end', 'two https://a.test/1 mid https://b.test/2 end'],
    [`${splitStraddle}https://c.test/?key=FAKE_SPLIT after`, `${splitStraddle}https://c.test/ af`],
    [`${splitAfter200}https://d.test/longpath?key=FAKE_PAST200`, `${splitAfter200}https://d.te`],
    ['https://a.test/p?' + 'x'.repeat(220) + ' https://b.test/q?key=FAKE_AFTER_200 end', 'https://a.test/p https://b.test/q end'],
    ['<img src=x onerror=alert(1)> <<user>> {{macro}}', '<img src=x onerror=alert(1)> <<user>> {{macro}}'],
    ['a'.repeat(199) + '\u{1F600}' + 'z', 'a'.repeat(199) + ' '],
  ]
  for (const [input, expected] of cases) {
    const out = sanitizeText(input)
    expect(out).toBe(expected)
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out).not.toMatch(/FAKE_|user:pass|alice:s3cr3t/)
    expect(/[\p{Cc}\p{Cs}]/u.test(out)).toBe(false)
  }
})

test('sanitizeText handles 1 MB plain, 10k short URLs, 2k :// and 2k / each under 50 ms', () => {
  const inputs: [string, string][] = [
    ['1MB plain', 'a'.repeat(1_000_000)],
    ['10k URLs', 'https://a.test/p?k=FAKE_SECRET '.repeat(10_000)],
    ['2k ://', '://'.repeat(667).slice(0, 2000)],
    ['2k /', '/'.repeat(2000)],
  ]
  const timings: string[] = []
  for (const [label, text] of inputs) {
    const t0 = performance.now()
    const out = sanitizeText(text)
    const ms = performance.now() - t0
    timings.push(`${label}=${ms.toFixed(3)}ms`)
    expect(out.length).toBeLessThanOrEqual(200)
    expect(out).not.toContain('FAKE_SECRET')
    expect(ms, `${label} took ${ms.toFixed(2)} ms`).toBeLessThan(50)
  }
  console.log(`SANITIZE_TIMINGS ${timings.join(' ')}`)
})

test('publish guard fences each identity field one at a time during encryption and before write, holds no key cache, and catches throws', async () => {
  const rec = createConsoleRecord()
  expect('confirm' in rec).toBe(false)
  rec.push(1, 'warn', '#item', 'first warning', 'uid-A')

  const slot1 = { id: 'session-1' }
  const slot2 = { id: 'session-2' }
  const base = (): ConsoleKey => ({ uid: 'uid-A', v1: true, gen: 1, slot: slot1 })

  // Change ONE field at a time during encryption await: uid, mode (v1), generation, slot, or clear
  const mutations: [string, ConsoleKey | null][] = [
    ['uid', { ...base(), uid: 'uid-B' }],
    ['mode', { ...base(), v1: false }],
    ['gen', { ...base(), gen: 2 }],
    ['slot', { ...base(), slot: slot2 }],
    ['cleared', null],
  ]
  for (const [label, next] of mutations) {
    let current: ConsoleKey | null = base()
    const enc = deferred<string>()
    const p = rec.prepare(() => current, () => enc.promise)
    current = next
    enc.resolve(`cipher-${label}`)
    const read = await p
    expect(read?.() ?? null, `stale cipher refused when ${label} changed during encrypt`).toBeNull()
  }

  // Steady key publishes; no cache is held between calls (each beat encrypts fresh under current key)
  let current: ConsoleKey | null = base()
  let calls = 0
  const encSteady = async (plain: string) => `v1:${++calls}:${plain.length}`
  const read1 = await rec.prepare(() => current, encSteady)
  expect(read1?.()).toBe(`v1:1:${JSON.stringify(rec.lines).length}`)
  const read2 = await rec.prepare(() => current, encSteady)
  expect(read2?.()).toBe(`v1:2:${JSON.stringify(rec.lines).length}`)
  expect(calls).toBe(2)

  // Synchronous pre-write check refuses if any field changes or clears AFTER prepare resolved
  const readPending = await rec.prepare(() => current, encSteady)
  current = { ...base(), v1: false }
  expect(readPending?.()).toBeNull()

  // Readiness throw during prepare OR pre-write check never throws
  current = base()
  expect(
    await rec.prepare(
      () => {
        throw new Error('localStorage unavailable')
      },
      encSteady
    )
  ).toBeNull()
  let shouldThrow = false
  const readBeforeThrow = await rec.prepare(
    () => {
      if (shouldThrow) throw new Error('storage failed before enqueue')
      return current
    },
    encSteady
  )
  shouldThrow = true
  expect(readBeforeThrow?.()).toBeNull()

  // Encryption rejection returns null without throwing
  expect(
    await rec.prepare(
      () => current,
      async () => {
        throw new Error('crypto failed')
      }
    )
  ).toBeNull()
})

test('startup attribution empties cached-user lines when a different user is confirmed, keeps same-user early lines', async () => {
  // Different confirmed user via prepare
  const recA = createConsoleRecord()
  recA.push(1, 'warn', null, 'pre-user server warning', null)
  recA.push(2, 'warn', null, 'cached user A warning', 'uid-cached-A')
  expect(recA.lines.length).toBe(2)
  const keyB: ConsoleKey = { uid: 'uid-confirmed-B', v1: true, gen: 1, slot: {} }
  let encryptedPlain = ''
  const readB = await recA.prepare(
    () => keyB,
    async plain => {
      encryptedPlain = plain
      return 'cipher-B'
    }
  )
  expect(readB?.()).toBe('cipher-B')
  expect(JSON.parse(encryptedPlain)).toEqual([])
  expect(recA.lines).toEqual([])

  // Different confirmed user arriving via push (replay)
  const recReplay = createConsoleRecord()
  recReplay.push(10, 'warn', null, 'warning under cached A', 'uid-cached-A')
  recReplay.push(20, 'error', '#b_item', 'error under confirmed B', 'uid-confirmed-B')
  expect(recReplay.lines).toEqual([
    { time: 20, level: 'error', item: '#b_item', text: 'error under confirmed B' },
  ])

  // Same confirmed user preserves early warnings across prepare
  const recSame = createConsoleRecord()
  recSame.push(1, 'warn', null, 'pre-user warning', null)
  recSame.push(2, 'warn', '#early', 'returning user warning', 'uid-same')
  let samePlain = ''
  const keySame: ConsoleKey = { uid: 'uid-same', v1: true, gen: 1, slot: {} }
  const readSame = await recSame.prepare(
    () => keySame,
    async plain => {
      samePlain = plain
      return 'cipher-same'
    }
  )
  expect(readSame?.()).toBe('cipher-same')
  expect(JSON.parse(samePlain).map((l: { text: string }) => l.text)).toEqual([
    'pre-user warning',
    'returning user warning',
  ])
})

test('a lone startup warning without a known user goes to the first account that is ready', async () => {
  const rec = createConsoleRecord()
  rec.push(1, 'warn', null, 'server startup warning', null)
  const keyFirst: ConsoleKey = { uid: 'uid-first', v1: true, gen: 1, slot: {} }
  let encryptedPlain = ''
  const read = await rec.prepare(
    () => keyFirst,
    async plain => {
      encryptedPlain = plain
      return 'cipher-first'
    }
  )
  expect(read?.()).toBe('cipher-first')
  expect(JSON.parse(encryptedPlain)).toEqual([
    { time: 1, level: 'warn', item: null, text: 'server startup warning' },
  ])
})

test('shared v1 and v0 fixtures match createConsoleRecord output (paired with vault tests/test_mindpage_wakes.py)', async () => {
  const key = await importV1Key(new Uint8Array(32).fill(0x2a))
  const v0Secret = 'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU='
  const rec = createConsoleRecord()
  rec.push(1765820001000, 'debug', null, '[12ms] loaded client', 'secret-wakes-uid-42')
  rec.push(
    1765820002000,
    'warn',
    '#probe_item',
    'fetch https://api.example.test/v1?key=FAKE_APP_KEY failed for secret-wakes-uid-42',
    'secret-wakes-uid-42'
  )
  const v1 =
    '1!e52f2936d84744149c8ce701+wHGWziido069qVotDAhNTeIyK4xiLw0GfED5nQmKM2JP0Dq2GvfGaC8tv3eaDgvu9' +
    'OTjDOae1VpAvvqJQ1X0CVKE1ovN6ljNOwHf5GCJZXc+zDsHiq7l9NH8fjj7eDqBLq89MrCJWLnsyALGZtvnfrQO5qRt2' +
    'vRP+rXzdITA38gOv2eUMedl7r9X9FLXJki7JcnpW1sUS82YOs0KE/NjRK/FMsAOUKiVOqpT4QL2TYaE+BUvmnHvMl6/x' +
    'AFyXyAZdDX7Imv5vcVnazFH+dQ9EMdWd2WVuC6UttAfFsYge2ouKM4aWIZ'
  const v0 =
    'ac629fed34505f914bc8a111aZigR7HtpmlaFsZ9k6eaYn1NdrH+E/WGQqIFDuFsAyfN7ldAz++ZssUjhHjSfZFIm1OJ' +
    'NRWRy7esZPCJK57YY1Ahec+KmxabGz2R93FOOtVf0y7KJ2ionJfNc7XxvkxX3svQCAG0IU+ci2l7dE2Mya2I9P19nns8/' +
    '30OHXjIUx+m2pwFxkRWONcMUJ6Sitrc8Txc/xciupWGhpzH5aK8T97/kM+gx0N2AerLpbBrARx6ys9Q5loxRlCYWbe79' +
    'Jd76Qk5/Idu+yQytJ4I/vaDubD53NIKtI9xdQEHJ1/t/W+tuQtbwOSk'
  expect(JSON.parse(await decryptV1Text(v1, key))).toEqual(rec.lines)
  expect(JSON.parse(await decryptWithSecret(v0, v0Secret))).toEqual(rec.lines)
})
