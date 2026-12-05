// WHETHER A TAB'S CONSOLE LINE REPORTS A PERMISSION ERROR, for a row that asserts there was none
// (personal.spec.ts, the outside deletions). the words alone do not say so: with the Firestore client's
// debug logging on, the client prints the documents it handles, and a document's own text can hold the
// words (the anonymous seed's #gapi item names the error in its code). TWO of its messages print such a
// document, and each is told by its ENVELOPE alone: the client's log header (`[time]  @firebase/firestore:
// Firestore (version): `), then the message's own start, a Listen stream's received change or the local
// cache's write of a remote document. every other line is a permission error by the words or by a listen
// target's removal with code 7, whatever else it holds. nothing is told by a word or a field found
// somewhere in a line: a rule by the place of a document's name broke when the fields came in another
// order, and it dropped a refusal that carried a document (the code review of 2026-12-05). a client that
// words its messages otherwise is not skipped, so the row then fails on the echo and says so. (the row
// skipped the received change's line alone, and went red on the cache write's in one archived full gate)
const ECHO =
  /^\[[^\]]+\]\s+@firebase\/firestore: Firestore \([^)]+\): (?:WebChannelConnection RPC 'Listen' stream \S+ received: \{"documentChange":|SimpleDb PUT remoteDocumentsV14 <auto-key> )/
const DENIED = /PERMISSION_DENIED|permission-denied|"targetChangeType":"REMOVE".*"code":7/
export const isPermissionError = (line: string): boolean => !ECHO.test(line) && DENIED.test(line)
