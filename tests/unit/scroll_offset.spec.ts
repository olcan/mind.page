import { expect, test } from '@playwright/test'
import { parseZoomFactor, scrollOffset, zoomFactor, zoomedBottomPadding } from '../../src/scroll_offset.js'

test('iPhone Home Screen window at 85% page zoom gives zero offset', () => {
  // live phone numbers: visualViewport.scale is 0.85 while innerHeight, visualViewport.height,
  // and body.offsetHeight are all 1022 and layout/visual widths match (unpinched)
  expect(scrollOffset(1022, 1022, 462, { width: 462, scale: 0.85 })).toBe(0)
  // sub-pixel rounding between integer clientWidth and floating-point visualViewport.width
  // at non-integer zoomed widths (e.g. 393 / 0.85 = 462.35, 390 / 0.85 = 458.82) also stays 0
  expect(scrollOffset(1022, 1022, 462, { width: 462.35, scale: 0.85 })).toBe(0)
  expect(scrollOffset(1022, 1022, 458, { width: 458.82, scale: 0.85 })).toBe(0)
  // page zoom >100% (e.g. 125%) also scales both widths together and stays 0
  expect(scrollOffset(675, 675, 312, { width: 312, scale: 1.25 })).toBe(0)
})

test('100% zoom gives zero offset', () => {
  expect(scrollOffset(844, 844, 390, { width: 390, scale: 1 })).toBe(0)
})

test('a pinch of 2 with window height halved gives zero offset, as before', () => {
  expect(scrollOffset(422, 844, 390, { width: 195, scale: 2 })).toBe(0)
  expect(scrollOffset(272, 844, 390, { width: 195, scale: 2 })).toBe(-300)
  // a pinch of 2 on top of an 85% page zoom: the reported scale (1.7) is not the pinch
  expect(scrollOffset(511, 1022, 462, { width: 231, scale: 1.7 })).toBe(0)
})

test('shrunk window height at scale 1 keeps the old keyboard offset unchanged', () => {
  expect(scrollOffset(544, 844, 390, { width: 390, scale: 1 })).toBe(-300)
  expect(scrollOffset(722, 1022, 462, { width: 462, scale: 0.85 })).toBe(-300)
})

test('zero, missing, negative, or non-finite widths fall back to ratio 1', () => {
  expect(scrollOffset(1022, 1022, 0, { width: 462, scale: 0.85 })).toBe(0)
  expect(scrollOffset(1022, 1022, 462, { width: 0, scale: 0.85 })).toBe(0)
  expect(scrollOffset(544, 844, 390, { width: 0, scale: 1 })).toBe(-300)
  expect(scrollOffset(544, 844, 0, { width: 0, scale: 2 })).toBe(-300)
  expect(scrollOffset(544, 844, undefined, null)).toBe(-300)
  expect(scrollOffset(1022, 1022, Number.NaN, { width: 462, scale: 0.85 })).toBe(0)
  expect(scrollOffset(1022, 1022, 462, { width: -10, scale: 0.85 })).toBe(0)
})

test('parseZoomFactor and zoomFactor match CSS zoom for decimals and percentages and reject invalid inputs', () => {
  expect(parseZoomFactor('85%')).toBeCloseTo(0.85, 6)
  expect(parseZoomFactor('125%')).toBeCloseTo(1.25, 6)
  expect(parseZoomFactor('100%')).toBe(1)
  expect(parseZoomFactor('85.5%')).toBeCloseTo(0.855, 6)
  expect(parseZoomFactor('0.85')).toBe(0.85)
  expect(parseZoomFactor('.85')).toBe(0.85)
  expect(parseZoomFactor('+0.85')).toBe(0.85)
  expect(parseZoomFactor('1.25')).toBe(1.25)
  expect(parseZoomFactor(' 85% ')).toBeCloseTo(0.85, 6)
  // refused: 0 / 0%, negatives, non-numeric words, trailing tokens, units, non-finite / underflow, empty
  for (const bad of ['0', '0%', '-1', '-50%', 'abc', '2 3', '1.5px', '0.85foo', 'Infinity', 'NaN', 'normal', '1e-320', '1e309', '']) {
    expect(parseZoomFactor(bad), `reject ${JSON.stringify(bad)}`).toBeNull()
    expect(zoomFactor(bad), `fallback 1 for ${JSON.stringify(bad)}`).toBe(1)
  }
  expect(parseZoomFactor(null)).toBeNull()
  expect(parseZoomFactor(undefined)).toBeNull()
  expect(zoomFactor(null)).toBe(1)
  expect(zoomFactor('85%')).toBeCloseTo(0.85, 6)
  expect(zoomFactor('0.85')).toBe(0.85)
  expect(zoomFactor('1.25')).toBe(1.25)
})

test('zoomedBottomPadding leaves unzoomed pages untouched and keeps zoomed short pages scrollable to the header', () => {
  // no zoom (z == 1): untouched on iOS and desktop
  expect(zoomedBottomPadding(1, true, 951)).toBe('')
  expect(zoomedBottomPadding(1, false, 720)).toBe('612px')
  // zoom < 1 (0.85, 0.5): scaled to 100% viewport height on screen so header is reachable even with 0 items
  expect(zoomedBottomPadding(0.85, true, 951)).toBe('calc(100vh / 0.85)')
  expect(zoomedBottomPadding(0.85, false, 720)).toBe(`${720 / 0.85}px`)
  expect(zoomedBottomPadding(0.5, true, 951)).toBe('calc(100vh / 0.5)')
  expect(zoomedBottomPadding(0.5, false, 720)).toBe('1440px')
  // slight zoom > 1 where 0.85 * z < 1 (1.05): also boosted to 100% viewport height on screen
  expect(zoomedBottomPadding(1.05, true, 951)).toBe('calc(100vh / 1.05)')
  expect(zoomedBottomPadding(1.05, false, 720)).toBe(`${720 / 1.05}px`)
  // zoom >= 1/0.85 (1.25): default 85vh / 0.85 * viewHeight already exceeds 100% viewport height on screen
  expect(zoomedBottomPadding(1.25, true, 951)).toBe('')
  expect(zoomedBottomPadding(1.25, false, 720)).toBe('612px')
})
