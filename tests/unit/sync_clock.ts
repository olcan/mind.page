// Shared fake clock and deferred promise helpers for sync sign and producer unit tests.

type Task = { id: number; at: number; fn: () => void; cancelled: boolean }

export function createClock(start = 10_000) {
  let time = start
  let nextId = 1
  let setTimerCalls = 0
  const tasks: Task[] = []
  const setTimer = (fn: () => void, ms: number) => {
    setTimerCalls++
    const task: Task = { id: nextId++, at: time + Math.max(0, ms), fn, cancelled: false }
    tasks.push(task)
    return task.id
  }
  const clearTimer = (id: number | undefined) => {
    if (id === undefined) return
    const task = tasks.find(t => t.id === id)
    if (task) task.cancelled = true
  }
  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  }
  const advance = async (ms: number) => {
    const target = time + ms
    while (true) {
      let next: Task | null = null
      for (const t of tasks) {
        if (t.cancelled || t.at > target) continue
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
      }
      if (!next) break
      next.cancelled = true
      time = next.at
      next.fn()
      await flushMicrotasks()
    }
    time = target
    await flushMicrotasks()
  }
  const activeCount = () => tasks.filter(t => !t.cancelled).length
  const activeDeadlines = () => tasks.filter(t => !t.cancelled).map(t => t.at).sort((a, b) => a - b)
  const totalTimersArmed = () => setTimerCalls
  const jumpAndFireNext = async (newTime: number) => {
    let next: Task | null = null
    for (const t of tasks) {
      if (t.cancelled) continue
      if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
    }
    time = newTime
    if (next) {
      next.cancelled = true
      next.fn()
    }
    await flushMicrotasks()
  }
  return {
    now: () => time,
    setTimer,
    clearTimer,
    advance,
    flushMicrotasks,
    activeCount,
    activeDeadlines,
    totalTimersArmed,
    jumpAndFireNext,
  }
}

export function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
