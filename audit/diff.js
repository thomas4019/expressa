// Field-by-field compare of two documents for the audit trail.
//
// Paths are dot paths. List items that carry an _id or id are matched by it
// and shown as `refunds[id=r_91].status`, with a move recorded on
// `refunds[order]` as the ids before and after; other lists are compared whole.
// Rules are dot paths too, where `*` matches one level (a key, or a list
// item). A rule covers everything under it. Skipped paths are left out;
// masked paths are recorded as changed with no values.

const ID_KEYS = ['_id', 'id']
const MASKED = '[masked]'

function isPlainObject (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
}

function isEqual (a, b) {
  if (a === b) {
    return true
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    return a.every((item, i) => isEqual(item, b[i]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) {
      if (!isEqual(a[key], b[key])) {
        return false
      }
    }
    return true
  }
  return false
}

function compileRules ({ mask = [], skip = [] } = {}) {
  const toSegments = (pattern) => String(pattern).split('.').filter(Boolean)
  return {
    mask: mask.map(toSegments),
    skip: skip.map(toSegments),
  }
}

function covers (rule, segments) {
  if (rule.length === 0 || rule.length > segments.length) {
    return false
  }
  return rule.every((part, i) => part === '*' || part === segments[i])
}

function ruleFor (segments, rules) {
  if (!rules || segments.length === 0) {
    return null
  }
  if (rules.skip.some((rule) => covers(rule, segments))) {
    return 'skip'
  }
  if (rules.mask.some((rule) => covers(rule, segments))) {
    return 'mask'
  }
  return null
}

function pathToString (segments) {
  return segments.reduce((path, segment) => {
    if (segment.startsWith('[')) {
      return path + segment
    }
    return path ? path + '.' + segment : segment
  }, '')
}

// A deep copy with skipped paths removed and masked paths replaced. Always
// copies, so a caller changing its document later cannot change the row.
function scrub (value, segments, rules) {
  if (Array.isArray(value)) {
    const out = []
    value.forEach((item, i) => {
      const child = segments.concat(`[${i}]`)
      const rule = ruleFor(child, rules)
      if (rule === 'skip') {
        return
      }
      out.push(rule === 'mask' ? MASKED : scrub(item, child, rules))
    })
    return out
  }
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value)) {
      const child = segments.concat(key)
      const rule = ruleFor(child, rules)
      if (rule === 'skip') {
        continue
      }
      out[key] = rule === 'mask' ? MASKED : scrub(value[key], child, rules)
    }
    return out
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  return value
}

function listKey (a, b) {
  const items = a.concat(b)
  if (items.length === 0) {
    return null
  }
  for (const key of ID_KEYS) {
    const usable = items.every((item) => isPlainObject(item) && (typeof item[key] === 'string' || typeof item[key] === 'number'))
    const unique = (list) => new Set(list.map((item) => String(item[key]))).size === list.length
    if (usable && unique(a) && unique(b)) {
      return key
    }
  }
  return null
}

function change (segments, from, to, rules) {
  const entry = { field: pathToString(segments) }
  if (from !== undefined) {
    entry.from = scrub(from, segments, rules)
  }
  if (to !== undefined) {
    entry.to = scrub(to, segments, rules)
  }
  return entry
}

function walk (a, b, segments, out, rules) {
  const rule = ruleFor(segments, rules)
  if (rule === 'skip' || isEqual(a, b)) {
    return
  }
  if (rule === 'mask') {
    out.push({ field: pathToString(segments), masked: true })
    return
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    for (const key of keys) {
      walk(a[key], b[key], segments.concat(key), out, rules)
    }
    return
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const key = listKey(a, b)
    if (key) {
      const byId = (list) => new Map(list.map((item) => [String(item[key]), item]))
      const before = byId(a)
      const after = byId(b)
      for (const id of new Set([...before.keys(), ...after.keys()])) {
        const child = segments.concat(`[${key}=${id}]`)
        if (before.has(id) && after.has(id)) {
          walk(before.get(id), after.get(id), child, out, rules)
        } else if (ruleFor(child, rules) !== 'skip') {
          out.push(change(child, before.get(id), after.get(id), rules))
        }
      }
      // Items on both sides that moved: the order often means something.
      const kept = (list, other) => list.map((item) => String(item[key])).filter((id) => other.has(id))
      if (!isEqual(kept(a, after), kept(b, before))) {
        out.push({
          field: pathToString(segments.concat('[order]')),
          from: a.map((item) => String(item[key])),
          to: b.map((item) => String(item[key])),
        })
      }
      return
    }
  }
  // Compared whole (a list without ids, or a value that changed type), so a
  // change only to skipped fields inside it is no change, and a change only
  // to masked ones is shown as masked.
  const skipOnly = rules && { mask: [], skip: rules.skip }
  if (isEqual(scrub(a, segments, skipOnly), scrub(b, segments, skipOnly))) {
    return
  }
  const entry = change(segments, a, b, rules)
  out.push(isEqual(entry.from, entry.to) ? { field: entry.field, masked: true } : entry)
}

function diff (before, after, rules) {
  const out = []
  walk(before, after, [], out, rules)
  return out
}

module.exports = {
  diff,
  scrub,
  isEqual,
  compileRules,
  MASKED,
}
