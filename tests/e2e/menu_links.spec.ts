import { expect, test } from '@playwright/test'
import { loadAnonymous } from './helpers.js'

// Menu item (#_menu) link rows: every cell in a row (tags, links, a single link, or a mix of tags
// and links) keeps its 2px margins on all four sides, so all cells in a row share one top and one
// bottom and the gaps above and below a links row match the gap between two tags rows.
// Runs in the default Body layout on the read-only anonymous visitor page (`_create` stays local
// in memory and writes nothing to Firestore) using the anonymous corpus's own `#macros` `jslink`
// macro, which emits `<a href="#" onmousedown="..." onclick="...">text</a>`.

type CellBox = {
  tag: string
  text: string
  href: string | null
  hasOnMouseDown: boolean
  top: number
  bottom: number
  height: number
  marginTop: string
  marginBottom: string
}

type RowBox = {
  name: string
  pTop: number
  pBottom: number
  pHeight: number
  cells: CellBox[]
}

const ROW_NAMES = ['tags1', 'tags2', 'links4', 'tags3', 'solo', 'tags4', 'mixed'] as const

const MENU_TEXT = [
  '#e2e_ml/alpha #e2e_ml/beta #e2e_ml/gamma #e2e_ml/delta',
  '#e2e_ml/one #e2e_ml/two #e2e_ml/three #e2e_ml/four',
  "<<jslink('void 0', 'First')>> \\",
  "<<jslink('void 0', 'Second')>> \\",
  "<<jslink('void 0', 'Third')>> \\",
  "<<jslink('void 0', 'Fourth')>>",
  '#e2e_ml/east #e2e_ml/west #e2e_ml/north #e2e_ml/south',
  "<<jslink('void 0', 'Solo')>>",
  '#e2e_ml/red #e2e_ml/blue #e2e_ml/gold #e2e_ml/jade',
  "<<jslink('void 0', 'Lead')>> \\",
  '#e2e_ml/mid1 #e2e_ml/mid2 \\',
  "<<jslink('void 0', 'Tail')>>",
  '#_menu',
].join('\n')

const round2 = (value: number) => Math.round(value * 100) / 100

const span = (values: number[]) => Math.max(...values) - Math.min(...values)

test('menu item link rows keep level tops, level bottoms, and tag-row gaps across first and last cells', async ({
  page,
  browserName,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  await page.setViewportSize({ width: 1200, height: 900 })
  await loadAnonymous(page)

  const layoutMode = await page.evaluate(() => window._scroller_mode)
  expect(layoutMode, 'default Body layout').toBe('body')

  const hasJslink = await page.evaluate(() => typeof (window as unknown as { jslink?: unknown }).jslink === 'function')
  expect(hasJslink, 'anonymous fixture #macros registers global jslink').toBe(true)

  const id = await page.evaluate(async text => {
    const created = (await window._create(text)) as { id: string } | null
    return created?.id ?? null
  }, MENU_TEXT)
  expect(id, 'created local menu item id').not.toBeNull()

  await page.evaluate(itemId => {
    location.hash = 'id:' + itemId
  }, id!)

  await expect
    .poll(
      () =>
        page.evaluate(itemId => {
          const elem = window._item('id:' + itemId, true)?.elem
          if (!elem?.closest('.column:not(.hidden)')) return 0
          return elem.querySelectorAll('.content.menu > p').length
        }, id!),
      { message: 'menu item rendered in visible column with all 7 rows', timeout: 30_000 }
    )
    .toBe(ROW_NAMES.length)

  const rows = await page.evaluate(
    ({ itemId, rowNames }): RowBox[] => {
      const elem = window._item('id:' + itemId, true)!.elem as HTMLElement
      const content = elem.querySelector('.content.menu') as HTMLElement
      const originTop = content.getBoundingClientRect().top
      const round = (value: number) => Math.round(value * 100) / 100
      const paragraphs = [...content.querySelectorAll(':scope > p')] as HTMLElement[]
      return paragraphs.map((p, index) => {
        const pRect = p.getBoundingClientRect()
        const visibleChildren = [...p.children].filter(
          child => getComputedStyle(child as HTMLElement).display !== 'none'
        ) as HTMLElement[]
        const cells: CellBox[] = visibleChildren.map(child => {
          const rect = child.getBoundingClientRect()
          const style = getComputedStyle(child)
          return {
            tag: child.tagName,
            text: (child.textContent ?? '').trim(),
            href: child.getAttribute('href'),
            hasOnMouseDown: child.hasAttribute('onmousedown'),
            top: round(rect.top - originTop),
            bottom: round(rect.bottom - originTop),
            height: round(rect.height),
            marginTop: style.marginTop,
            marginBottom: style.marginBottom,
          }
        })
        return {
          name: rowNames[index] ?? `row${index}`,
          pTop: round(pRect.top - originTop),
          pBottom: round(pRect.bottom - originTop),
          pHeight: round(pRect.height),
          cells,
        }
      })
    },
    { itemId: id!, rowNames: [...ROW_NAMES] }
  )

  const byName = Object.fromEntries(rows.map(row => [row.name, row])) as Record<(typeof ROW_NAMES)[number], RowBox>

  expect(
    rows.map(row => row.cells.map(cell => cell.tag)),
    'expected visible cell tags per menu row'
  ).toEqual([
    ['MARK', 'MARK', 'MARK', 'MARK'],
    ['MARK', 'MARK', 'MARK', 'MARK'],
    ['A', 'A', 'A', 'A'],
    ['MARK', 'MARK', 'MARK', 'MARK'],
    ['A'],
    ['MARK', 'MARK', 'MARK', 'MARK'],
    ['A', 'MARK', 'MARK', 'A'],
  ])

  for (const rowName of ['links4', 'solo', 'mixed'] as const) {
    for (const cell of byName[rowName].cells) {
      if (cell.tag === 'A') {
        expect(cell.href, `${rowName} "${cell.text}" href`).toBe('#')
        expect(cell.hasOnMouseDown, `${rowName} "${cell.text}" onmousedown`).toBe(true)
      }
    }
  }

  // Control: every tags-only row must be level both before and after the fix
  for (const rowName of ['tags1', 'tags2', 'tags3', 'tags4'] as const) {
    const row = byName[rowName]
    const tops = row.cells.map(cell => cell.top)
    const bottoms = row.cells.map(cell => cell.bottom)
    expect(span(tops), `${rowName} control tops level (${JSON.stringify(tops)})`).toBeLessThanOrEqual(0.5)
    expect(span(bottoms), `${rowName} control bottoms level (${JSON.stringify(bottoms)})`).toBeLessThanOrEqual(0.5)
  }

  const tags1Bottom = Math.max(...byName.tags1.cells.map(cell => cell.bottom))
  const tags2Top = Math.min(...byName.tags2.cells.map(cell => cell.top))
  const tags2Bottom = Math.max(...byName.tags2.cells.map(cell => cell.bottom))
  const tags3Top = Math.min(...byName.tags3.cells.map(cell => cell.top))
  const tags3Bottom = Math.max(...byName.tags3.cells.map(cell => cell.bottom))
  const tags4Top = Math.min(...byName.tags4.cells.map(cell => cell.top))
  const tags4Bottom = Math.max(...byName.tags4.cells.map(cell => cell.bottom))

  const tagsGap = round2(tags2Top - tags1Bottom)
  expect(tagsGap, 'reference gap between two tags rows is positive').toBeGreaterThan(0)

  const links4GapsAbove = byName.links4.cells.map(cell => round2(cell.top - tags2Bottom))
  const links4GapsBelow = byName.links4.cells.map(cell => round2(tags3Top - cell.bottom))
  const soloGapAbove = round2(byName.solo.cells[0].top - tags3Bottom)
  const soloGapBelow = round2(tags4Top - byName.solo.cells[0].bottom)
  const mixedGapsAbove = byName.mixed.cells.map(cell => round2(cell.top - tags4Bottom))
  const tags1BottomInset = round2(byName.tags1.pBottom - byName.tags1.cells[0].bottom)
  const mixedBottomInsets = byName.mixed.cells.map(cell => round2(byName.mixed.pBottom - cell.bottom))

  console.log(
    `MENU_LINKS_BOXES=${JSON.stringify({
      browserName,
      layoutMode,
      tagsGap,
      links4GapsAbove,
      links4GapsBelow,
      soloGapAbove,
      soloGapBelow,
      mixedGapsAbove,
      tags1BottomInset,
      mixedBottomInsets,
      rows,
    })}`
  )

  // Links row (four links joined with space + backslash): level tops, level bottoms, matching gaps
  const links4Tops = byName.links4.cells.map(cell => cell.top)
  const links4Bottoms = byName.links4.cells.map(cell => cell.bottom)
  expect
    .soft(span(links4Tops), `links4 tops share one top (${JSON.stringify(links4Tops)})`)
    .toBeLessThanOrEqual(0.5)
  expect
    .soft(span(links4Bottoms), `links4 bottoms share one bottom (${JSON.stringify(links4Bottoms)})`)
    .toBeLessThanOrEqual(0.5)
  for (const [i, gap] of links4GapsAbove.entries()) {
    expect
      .soft(Math.abs(gap - tagsGap), `links4[${i}] gap above (${gap}) matches tagsGap (${tagsGap})`)
      .toBeLessThanOrEqual(0.5)
  }
  for (const [i, gap] of links4GapsBelow.entries()) {
    expect
      .soft(Math.abs(gap - tagsGap), `links4[${i}] gap below (${gap}) matches tagsGap (${tagsGap})`)
      .toBeLessThanOrEqual(0.5)
  }

  // Single-link row (both :first-child and :last-child): gaps above and below match tagsGap
  expect
    .soft(Math.abs(soloGapAbove - tagsGap), `solo gap above (${soloGapAbove}) matches tagsGap (${tagsGap})`)
    .toBeLessThanOrEqual(0.5)
  expect
    .soft(Math.abs(soloGapBelow - tagsGap), `solo gap below (${soloGapBelow}) matches tagsGap (${tagsGap})`)
    .toBeLessThanOrEqual(0.5)

  // Mixed row (link first, two tags, link last): level tops, level bottoms, matching gap and bottom inset
  const mixedTops = byName.mixed.cells.map(cell => cell.top)
  const mixedBottoms = byName.mixed.cells.map(cell => cell.bottom)
  expect
    .soft(span(mixedTops), `mixed tops share one top (${JSON.stringify(mixedTops)})`)
    .toBeLessThanOrEqual(0.5)
  expect
    .soft(span(mixedBottoms), `mixed bottoms share one bottom (${JSON.stringify(mixedBottoms)})`)
    .toBeLessThanOrEqual(0.5)
  for (const [i, gap] of mixedGapsAbove.entries()) {
    expect
      .soft(Math.abs(gap - tagsGap), `mixed[${i}] gap above (${gap}) matches tagsGap (${tagsGap})`)
      .toBeLessThanOrEqual(0.5)
  }
  for (const [i, inset] of mixedBottomInsets.entries()) {
    expect
      .soft(
        Math.abs(inset - tags1BottomInset),
        `mixed[${i}] bottom inset (${inset}) matches tags1 bottom inset (${tags1BottomInset})`
      )
      .toBeLessThanOrEqual(0.5)
  }

  expect(pageErrors, 'zero pageerror events').toEqual([])
})
