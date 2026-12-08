// Which drawn train each board reading belongs to: the train built from it.
// A station's "now" then follows that train's dot.
import { boardReadingKey } from "./helpers.js"

export function ownReadings(boards, runs, now) {
  const key = (station, dest, plat, ttnt) => boardReadingKey(station, dest, plat, ttnt)
  const byKey = new Map()
  for (const run of runs) {
    if (run.seenAt !== now) continue
    for (const o of run.train.obs ?? []) byKey.set(key(o.station, run.dest, o.plat, o.ttnt), run.id)
  }
  const owners = new WeakMap()
  for (const board of boards) {
    for (const train of board.trains ?? []) {
      const id = byKey.get(key(board.station, train.dest, train.plat, train.ttnt))
      if (id) owners.set(train, id)
    }
  }
  return owners
}
