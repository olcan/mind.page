import { expect, test } from '@playwright/test'
import { MAX_ZOOM_FACTOR, MIN_ZOOM_FACTOR, parseZoomValue } from '../../src/zoom_value.js'

test('accepts unsigned decimal numbers and percentages with their CSS text and numeric factor', () => {
  expect(parseZoomValue('1')).toEqual({ text: '1', factor: 1 })
  expect(parseZoomValue('0.85')).toEqual({ text: '0.85', factor: 0.85 })
  expect(parseZoomValue('.85')).toEqual({ text: '.85', factor: 0.85 })
  expect(parseZoomValue('1.25')).toEqual({ text: '1.25', factor: 1.25 })
  expect(parseZoomValue('2')).toEqual({ text: '2', factor: 2 })
  expect(parseZoomValue('85%')).toEqual({ text: '85%', factor: 0.85 })
  expect(parseZoomValue('85.5%')).toEqual({ text: '85.5%', factor: 0.855 })
  expect(parseZoomValue('100%')).toEqual({ text: '100%', factor: 1 })
  expect(parseZoomValue('125%')).toEqual({ text: '125%', factor: 1.25 })
  // surrounding whitespace is trimmed from the CSS text; leading zeros are valid CSS numbers
  expect(parseZoomValue('  0.85  ')).toEqual({ text: '0.85', factor: 0.85 })
  expect(parseZoomValue('\t85%\n')).toEqual({ text: '85%', factor: 0.85 })
  expect(parseZoomValue('00.85')).toEqual({ text: '00.85', factor: 0.85 })
  expect(parseZoomValue('085%')).toEqual({ text: '085%', factor: 0.85 })
  // equivalent percentage and decimal spellings parse to the exact same IEEE-754 factor
  for (const [pct, dec] of [
    ['86.4%', '.864'],
    ['26.9%', '0.269'],
    ['28.3%', '0.283'],
    ['85%', '0.85'],
    ['85.5%', '0.855'],
    ['399.99%', '3.9999'],
  ] as const) {
    expect(parseZoomValue(pct)?.factor, `${pct} matches ${dec} exactly`).toBe(parseZoomValue(dec)?.factor)
  }
  // regression witness: at 3024 px, 86.4% and .864 both give 5 columns (division by 100 gave 4)
  expect(Math.floor(3024 / parseZoomValue('86.4%')!.factor / 700)).toBe(5)
  expect(Math.floor(3024 / parseZoomValue('.864')!.factor / 700)).toBe(5)
})

test('enforces the [0.25, 4] factor bounds on both numbers and percentages', () => {
  expect(MIN_ZOOM_FACTOR).toBe(0.25)
  expect(MAX_ZOOM_FACTOR).toBe(4)

  // lower bound: at and just inside
  expect(parseZoomValue('0.25')).toEqual({ text: '0.25', factor: 0.25 })
  expect(parseZoomValue('.25')).toEqual({ text: '.25', factor: 0.25 })
  expect(parseZoomValue('25%')).toEqual({ text: '25%', factor: 0.25 })
  expect(parseZoomValue('25.0%')).toEqual({ text: '25.0%', factor: 0.25 })
  expect(parseZoomValue('0.2501')).toEqual({ text: '0.2501', factor: 0.2501 })
  expect(parseZoomValue('25.01%')).toEqual({ text: '25.01%', factor: 0.2501 })

  // lower bound: just outside and small values
  for (const raw of ['0.2499', '.2499', '24.99%', '24%', '0.85%', '.5%', '0', '0%', '0.0'])
    expect(parseZoomValue(raw), `below min: ${raw}`).toBeNull()

  // upper bound: at and just inside
  expect(parseZoomValue('4')).toEqual({ text: '4', factor: 4 })
  expect(parseZoomValue('4.0')).toEqual({ text: '4.0', factor: 4 })
  expect(parseZoomValue('400%')).toEqual({ text: '400%', factor: 4 })
  expect(parseZoomValue('400.0%')).toEqual({ text: '400.0%', factor: 4 })
  expect(parseZoomValue('3.9999')).toEqual({ text: '3.9999', factor: 3.9999 })
  expect(parseZoomValue('399.99%')).toEqual({ text: '399.99%', factor: 3.9999 })

  // upper bound: just outside and overflow
  for (const raw of ['4.0001', '400.01%', '4.01', '401%', '5', '500%', '9'.repeat(400)])
    expect(parseZoomValue(raw), `above max: ${raw}`).toBeNull()
})

test('refuses signs, exponents, trailing dots, CSS functions, junk, and empty values', () => {
  const refused: Array<string | null | undefined> = [
    // empty and missing
    '',
    '   ',
    '\t\n',
    null,
    undefined,
    // signs
    '+1',
    '+0.85',
    '+85%',
    '-1',
    '-0.85',
    '-85%',
    // exponents
    '1e0',
    '1E0',
    '8.5e-1',
    '1e2%',
    '1.e2',
    '1e-8%',
    '1E-8%',
    // trailing or bare dots
    '2.',
    '85.%',
    '0.',
    '.',
    '.%',
    '1..0',
    '..5',
    // CSS functions and keywords
    'calc(85%)',
    'calc(1)',
    'var(--zoom)',
    'normal',
    'reset',
    'initial',
    'inherit',
    'unset',
    'auto',
    // units, spaces, extra tokens, non-numeric
    '85 %',
    '85%%',
    '%',
    '1px',
    '1 2',
    '0.85 1',
    '0.85\n1',
    'abc',
    'NaN',
    'Infinity',
  ]
  for (const raw of refused) expect(parseZoomValue(raw), `refused: ${String(raw)}`).toBeNull()
})
