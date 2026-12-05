import { expect, test } from '@playwright/test'
import { isPermissionError } from '../e2e/permission_lines.js'

// a tab's console lines as the Firestore client (12.18.0) prints them with its debug logging on
const AT = '[2026-12-05T09:23:49.381Z]  @firebase/firestore: Firestore (12.18.0): '
const LISTEN = `${AT}WebChannelConnection RPC 'Listen' stream 0x2f239e00 received: `
// a seed item's document whose own text holds the words. MINIMIZED from the archived failure: the text is
// cut to its clause, and `time`, `attr` and `createTime` are left out
const NAME = '"name":"projects/olcanswiki-e2e6/databases/(default)/documents/items/ecEWz9Ex8L3uJMAJed5B"'
const FIELDS = '"fields":{"user":{"stringValue":"anonymous"},"text":{"stringValue":"#gapi ... on 401 or 403 errors w/ status PERMISSION_DENIED ..."}}'
const WHY = "\\nevaluation error at L25:19 for 'get' @ L25, Null value error. for 'get' @ L25"
const REMOVED = (code: number, more = '') => `${LISTEN}{"targetChange":{"targetChangeType":"REMOVE","targetIds":[1003],"cause":{"code":${code},"message":"${WHY}"${more}}}}`

test('the two debug messages that print a document are no permission errors, by their envelopes; a refusal is one, whatever else its line holds', () => {
  const echoes = [
    // the local cache's write of a remote document: the line the outside deletions' row went red on
    `${AT}SimpleDb PUT remoteDocumentsV14 <auto-key> {"prefixPath":[],"collectionGroup":"items","documentId":"ecEWz9Ex8L3uJMAJed5B","readTime":[1796462629,326064000],"hasCommittedMutations":false,"document":{${NAME},${FIELDS},"updateTime":"2026-12-05T09:22:16.029229000Z"}}`,
    // a listen stream's received change: the echo the row skipped already
    `${LISTEN}{"documentChange":{"document":{${NAME},${FIELDS},"updateTime":"2026-12-05T09:22:16.029229000Z"},"targetIds":[2]}}`,
    // CONSTRUCTED: the same change with the document's name after its fields (the client prints them as they came)
    `${LISTEN}{"documentChange":{"document":{${FIELDS},${NAME}},"targetIds":[2]}}`,
  ]
  expect(echoes.every(line => line.includes('PERMISSION_DENIED')), 'each echo holds the words').toBe(true)
  expect(echoes.map(isPermissionError), "a cache write's echo, a received change's, a reordered one's").toEqual([false, false, false])
  const refusals = [
    // CAPTURED in earlier runs of the browser lanes (the vault's landing archives of delete_rule_1202 and tabs_rules):
    // a Write stream's error, a listen target's removal with code 7, the shared client state's rejection
    `${AT}WebChannelConnection RPC 'Write' stream 0x15ace116 received error: {"message":"PERMISSION_DENIED: \\nevaluation error at L29:21 for 'delete' @ L29, Null value error. for 'delete' @ L29","status":"PERMISSION_DENIED"}`,
    REMOVED(7),
    `${AT}SharedClientState SET firestore_targets_firestore/[DEFAULT]/olcanswiki/_1 {"state":"rejected","updateTimeMs":1796344532736,"error":{"code":"permission-denied","message":"${WHY}"}}`,
    // after the client's source, not captured: its report of a listener's error
    `${AT}Uncaught Error in snapshot listener: FirebaseError: [code=permission-denied]: Missing or insufficient permissions.`,
    // CONSTRUCTED: a removal with code 7 whose cause carries a document in its details
    REMOVED(7, `,"details":[{"document":{${NAME}}}]`),
    // CONSTRUCTED: a line that is not the client's own log and only quotes a cache write
    'saw SimpleDb PUT remoteDocumentsV14 <auto-key> after PERMISSION_DENIED',
  ]
  expect(refusals.map(isPermissionError), 'refusals').toEqual([true, true, true, true, true, true])
  expect(isPermissionError(REMOVED(14)), 'a removal for another cause').toBe(false)
})
