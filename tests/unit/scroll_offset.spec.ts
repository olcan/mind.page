import { expect, test } from '@playwright/test'
import { elementScrollTop, scrollOffset } from '../../src/scroll_offset.js'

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

test('elementScrollTop derives body scrollTop from viewport rects independently of zoom or current scroll', () => {
  // unzoomed (669x951, 85vh padding = 808.34 px)
  expect(elementScrollTop(808.34, 0, 0)).toBeCloseTo(808.34, 5)
  // zoom 0.85: rendered padding 687.09 px; invariant whether at scrollTop 0, at rest, or scrolled down
  expect(elementScrollTop(687.09, 0, 0)).toBeCloseTo(687.09, 5)
  expect(elementScrollTop(0.09, 0, 687)).toBeCloseTo(687.09, 5)
  expect(elementScrollTop(-812.91, 0, 1500)).toBeCloseTo(687.09, 5)
  // zoom 1.25: rendered padding 1010.44 px; invariant at rest or scrolled down
  expect(elementScrollTop(1010.44, 0, 0)).toBeCloseTo(1010.44, 5)
  expect(elementScrollTop(-1089.56, 0, 2100)).toBeCloseTo(1010.44, 5)
  // non-zero scroller top cancels out cleanly
  expect(elementScrollTop(700.09, 13, 0)).toBeCloseTo(687.09, 5)
  expect(elementScrollTop(-99.91, -13, 774)).toBeCloseTo(687.09, 5)
  // non-finite inputs fall back to 0
  expect(elementScrollTop(Number.NaN, 0, 100)).toBe(0)
  expect(elementScrollTop(100, Number.POSITIVE_INFINITY, 0)).toBe(0)
  expect(elementScrollTop(100, 0, Number.NEGATIVE_INFINITY)).toBe(0)
})
