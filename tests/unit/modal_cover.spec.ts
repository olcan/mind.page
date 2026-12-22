import { expect, test } from '@playwright/test'
import { computePageCoverPlacement } from '../../src/modal_cover.js'

test('computePageCoverPlacement places cover at glass top, clamps to natural height, and cancels bounded drift', () => {
  expect(
    computePageCoverPlacement({
      pageTop: 1200,
      scrollY: 1200,
      innerHeight: 931,
      naturalScrollHeight: 4000,
    }),
  ).toEqual({ top: 1200, height: 931 })

  // Falls back to scrollY when visualViewport.pageTop is absent
  expect(
    computePageCoverPlacement({
      pageTop: null,
      scrollY: 850.4,
      innerHeight: 931,
      naturalScrollHeight: 3000,
    }),
  ).toEqual({ top: 850, height: 931 })

  // Clamps at page bottom so placing the cover never extends scrollHeight
  expect(
    computePageCoverPlacement({
      pageTop: 2500,
      scrollY: 2500,
      innerHeight: 931,
      naturalScrollHeight: 3000,
    }),
  ).toEqual({ top: 2069, height: 931 })

  // Clamps negative rubber-band overscroll to 0
  expect(
    computePageCoverPlacement({
      pageTop: -40,
      scrollY: -40,
      innerHeight: 931,
      naturalScrollHeight: 2000,
    }),
  ).toEqual({ top: 0, height: 931 })

  // Bounded drift adjustment cancels 1..64 px rectTop error and ignores >64 px outliers
  expect(
    computePageCoverPlacement({
      pageTop: 1200,
      scrollY: 1200,
      innerHeight: 931,
      naturalScrollHeight: 4000,
      rectTop: 14,
    }),
  ).toEqual({ top: 1186, height: 931 })

  expect(
    computePageCoverPlacement({
      pageTop: 1200,
      scrollY: 1200,
      innerHeight: 931,
      naturalScrollHeight: 4000,
      rectTop: 120,
    }),
  ).toEqual({ top: 1200, height: 931 })

  // Drift adjustment stays clamped to naturalScrollHeight - height (no scroll tail)
  expect(
    computePageCoverPlacement({
      pageTop: 2065,
      scrollY: 2065,
      innerHeight: 931,
      naturalScrollHeight: 3000,
      rectTop: -20,
    }),
  ).toEqual({ top: 2069, height: 931 })

  // Short page: height clamps to naturalScrollHeight
  expect(
    computePageCoverPlacement({
      pageTop: 0,
      scrollY: 0,
      innerHeight: 931,
      naturalScrollHeight: 600,
    }),
  ).toEqual({ top: 0, height: 600 })

  // B4: underlying page shrinks from 4000 to 3500 while cover sat at page end (3069 + 931 = 4000)
  expect(
    computePageCoverPlacement({
      pageTop: 3069,
      scrollY: 3069,
      innerHeight: 931,
      naturalScrollHeight: 3500,
    }),
  ).toEqual({ top: 2569, height: 931 })

  // Constant >64 px uncorrectable discrepancy (e.g. 186 px) leaves placement unchanged
  expect(
    computePageCoverPlacement({
      pageTop: 1500,
      scrollY: 1500,
      innerHeight: 931,
      naturalScrollHeight: 4000,
      rectTop: 186,
    }),
  ).toEqual({ top: 1500, height: 931 })
})
