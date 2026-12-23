import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import _ from 'lodash'
import { attrSaveStep } from '../../src/welcome.js'
import { hasChangedAttrs } from '../../src/unsaved_list.js'

// the REAL held attribute task (index.svelte `_update_attr_async`, extracted by name) with small
// fakes: a held turn must leave a null attribute map untouched — initializing it made an
// unchanged item look dirty to discardEdits (attr vs savedAttr), whose save then wrote the cached
// text before the confirmation (welcome_gate round 1). restoring `_item.attr ??= {}` ahead of the
// verdict fails the first row
const source = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
const body = source.match(/\n    _update_attr_async\(prop\) \{\n([\s\S]*?)\n    \}\n\n    get elem\(\)/)?.[1]
if (!body) throw new Error('_update_attr_async not found in index.svelte')

const witness = ({
  confirmed,
  exists = true,
  stored = null,
  editing = false,
  held = false,
}: {
  confirmed: boolean
  exists?: boolean
  stored?: any
  editing?: boolean
  held?: boolean
}) => {
  const window = { _server_confirmed: confirmed }
  const record = { id: 'x', editable: false, shared: null, attr: stored, savedAttr: _.cloneDeep(stored) } // as onEditorDone leaves a plain item
  let saves = 0
  let changed = 0
  let turn: (() => any) | undefined
  const self = { id: 'x', editable: false, editing, dispatch_task: (_name: string, fn: () => any) => void (turn = fn) }
  const method = new Function(
    'attrSaveStep',
    '_',
    '_exists',
    'item',
    'itemAttrChanged',
    'hasFixedRemovalHold',
    'saveItem',
    'window',
    `return function (prop) {${body}}`
  )(
    attrSaveStep,
    _,
    () => exists,
    () => record,
    () => void changed++,
    () => held,
    () => void saves++,
    window
  )
  method.call(self, 'editable') // the setter's dispatch
  return { record, run: () => turn!(), saves: () => saves, changed: () => changed }
}

test('a held turn (unconfirmed) retries and leaves the null attribute map untouched, with no save', () => {
  const w = witness({ confirmed: false })
  expect(w.run()).toBe(250)
  expect(w.record.attr, 'the container stays null').toBeNull()
  expect(_.isEqual(w.record.attr, w.record.savedAttr), 'discardEdits sees no dirty attr').toBe(true)
  expect(w.saves()).toBe(0)
  expect(w.changed()).toBe(0)
})

test('a confirmed turn initializes the map, mirrors the value, notifies and saves once', () => {
  const w = witness({ confirmed: true })
  expect(w.run()).toBeUndefined()
  expect(w.record.attr).toEqual({ editable: false })
  expect(w.saves()).toBe(1)
  expect(w.changed()).toBe(1)
})

test('a confirmed turn with the value already persisted saves nothing', () => {
  const w = witness({ confirmed: true, stored: { editable: false } })
  expect(w.run()).toBeUndefined()
  expect(w.saves()).toBe(0)
  expect(w.changed()).toBe(0)
})

test('a deleted item cancels before any decision', () => {
  const w = witness({ confirmed: false, exists: false })
  expect(w.run()).toBeUndefined()
  expect(w.record.attr).toBeNull()
})

test('unconfirmed retry and editor-open mirrored turn both register as changedAttrs with no save task', () => {
  const opts = { readonly: false, fixed: false, equal: _.isEqual }
  const held = witness({ confirmed: false })
  expect(held.run()).toBe(250)
  expect([held.record.attr, held.saves()]).toEqual([null, 0])
  expect(hasChangedAttrs(held.record, opts), 'unconfirmed toggle with no saveTask is dirty').toBe(true)

  const openEditor = witness({ confirmed: true, editing: true })
  expect(openEditor.run()).toBeUndefined()
  expect(openEditor.record.attr, 'editor-open turn mirrored attr without saving').toEqual({ editable: false })
  expect(openEditor.saves()).toBe(0)
  expect(hasChangedAttrs(openEditor.record, opts), 'editor-open mirrored attr with no saveTask stays dirty vs savedAttr').toBe(true)
})

test('a fixed-page remotely removed item suppresses staging and saving even when confirmed', () => {
  const w = witness({ confirmed: true, held: true, stored: { shared: { keys: ['k'], indices: { k: 0 } } } })
  expect(w.run()).toBeUndefined()
  expect(w.record.attr).toEqual({ shared: { keys: ['k'], indices: { k: 0 } } })
  expect(w.saves()).toBe(0)
  expect(w.changed()).toBe(0)
})
