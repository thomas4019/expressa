const crypto = require('crypto')
const context = require('./context')
const { diff, scrub, compileRules } = require('./diff')

// Records who changed what in collections that switch auditing on, by
// wrapping the collection's database object. Every write goes through that
// object (REST routes, custom endpoints, schedules), so all of them are
// covered without each caller opting in.

const UPDATE_OPERATORS = [
  '$set', '$unset', '$inc', '$mul', '$min', '$max', '$push', '$pull',
  '$pullAll', '$addToSet', '$pop', '$currentDate', '$setOnInsert',
]

function stripNullBytes (value) {
  return typeof value === 'string' ? value.split('\u0000').join('') : value
}

// Query strings can carry tokens and access keys, so only the path is kept.
function withoutQuery (url) {
  return typeof url === 'string' ? stripNullBytes(url.split('?')[0]) : url
}

function routeName (req) {
  const routePath = req.route ? req.route.path : req.path
  let name = `${req.method} ${req.baseUrl || ''}${routePath}`
  if (req.params && req.params.collection) {
    name = name.replace(':collection', req.params.collection)
  }
  return name
}

// The paths a mongo-style update touches, or null when it can't tell (a
// whole replacement document, an unknown operator or a positional path).
function touchedPaths (update) {
  if (!update || typeof update !== 'object') {
    return null
  }
  const operators = Object.keys(update)
  if (operators.length === 0 || !operators.every((op) => op.startsWith('$'))) {
    return null
  }
  const paths = new Set()
  for (const op of operators) {
    const fields = update[op]
    if (!fields || typeof fields !== 'object') {
      return null
    }
    if (op === '$rename') {
      for (const [from, to] of Object.entries(fields)) {
        paths.add(from)
        paths.add(to)
      }
    } else if (UPDATE_OPERATORS.includes(op)) {
      Object.keys(fields).forEach((path) => paths.add(path))
    } else {
      return null
    }
  }
  const list = [...paths]
  if (list.some((path) => path.includes('$'))) {
    return null
  }
  // A path inside another touched path is already covered by it.
  return list.filter((path) => !list.some((other) => other !== path && path.startsWith(other + '.')))
}

function getPath (doc, segments) {
  return segments.reduce((value, key) => (value == null ? undefined : value[key]), doc)
}

function setPath (doc, segments, value) {
  let target = doc
  segments.slice(0, -1).forEach((key) => {
    target[key] ??= {}
    target = target[key]
  })
  target[segments[segments.length - 1]] = value
}

// Only the touched paths of a document, so the compare skips the rest.
function pick (doc, paths) {
  const out = {}
  for (const path of paths) {
    const segments = path.split('.')
    const value = getPath(doc, segments)
    if (value !== undefined) {
      setPath(out, segments, value)
    }
  }
  return out
}

// Rebuilds a partial document from a store's per-path results, where each
// is [value] when the path exists and null when it doesn't.
function fromValues (values, paths) {
  const out = {}
  paths.forEach((path, i) => {
    const value = Array.isArray(values) ? values[i] : undefined
    if (Array.isArray(value)) {
      setPath(out, path.split('.'), value[0])
    }
  })
  return out
}

// Orders rows written in the same millisecond by one process.
let sequence = 0

// Rows per insert, so one huge bulk change is not one huge statement.
const INSERT_BATCH = 1000

module.exports = function createAudit (router) {
  const configs = {}
  const pending = new Set()
  let errorHandler = function logAuditError (err) {
    console.error('audit: unable to write audit_log rows')
    console.error(err)
  }

  // Off unless the app turns it on, so apps that don't use it are untouched.
  function isOn () {
    return router.settings.audit_enabled === true
  }

  function enabledFor (collectionId) {
    return Boolean(configs[collectionId]) && isOn()
  }

  // Reads a collection's `audit` block. Returns whether it is switched on.
  function configure (collection) {
    const settings = collection.audit
    if (!settings || !settings.enabled || collection._id === 'audit_log') {
      delete configs[collection._id]
      return false
    }
    const skip = ['meta.updated'].concat(settings.skip || [])
    if (collection.enableLogin) {
      skip.push('password')
    }
    configs[collection._id] = {
      rules: compileRules({ mask: settings.mask || [], skip }),
      owners: Boolean(collection.documentsHaveOwners),
    }
    return true
  }

  function rulesFor (collectionId) {
    return configs[collectionId] ? configs[collectionId].rules : compileRules({ skip: ['meta.updated'] })
  }

  function ownerOf (collectionId, doc) {
    const config = configs[collectionId]
    const meta = doc && doc.meta
    if (!config || !config.owners || !meta || !meta.owner) {
      return {}
    }
    return { owner: meta.owner, owner_collection: meta.owner_collection }
  }

  // A request's context outlives the response when a long-lived resource
  // (a pooled connection, a timer, an emitter) was created during it, so a
  // callback fired later from that resource would name the wrong person.
  // Writes after the response name no one unless the code gave an actor.
  function detached (store) {
    return Boolean(store && store.response && store.response.finished && store.actor === undefined)
  }

  function actorFrom (store) {
    if (!store || detached(store)) {
      return null
    }
    if (store.actor !== undefined) {
      return store.actor
    }
    const req = store.req
    if (req && req.uid) {
      const user = req.user || {}
      return {
        id: req.uid,
        collection: req.ucollection,
        email: user.email,
        roles: Array.isArray(user.roles) ? user.roles.slice() : user.roles,
      }
    }
    return null
  }

  function sourceFrom (store) {
    const source = { type: 'unknown', ...(store && store.source) }
    if (source.type === 'api' && !source.name && store.req) {
      source.name = routeName(store.req)
    }
    if (detached(store)) {
      source.after_response = true
    }
    return source
  }

  function requestFrom (req) {
    return {
      id: req.requestId,
      method: req.method,
      url: withoutQuery(req.originalUrl || req.url),
      ip: req.ip,
      user_agent: stripNullBytes(req.headers && req.headers['user-agent']),
      referer: withoutQuery(req.headers && req.headers.referer),
    }
  }

  function buildRow (collectionId, documentId, action, fields = {}) {
    const store = context.current()
    const at = new Date().toISOString()
    const row = {
      _id: crypto.randomUUID(),
      collection: collectionId,
      document_id: documentId == null ? documentId : String(documentId),
      action,
      at,
      seq: ++sequence,
      actor: actorFrom(store),
      source: sourceFrom(store),
      changes: fields.changes || [],
    }
    if (store && store.req && !detached(store)) {
      row.request = requestFrom(store.req)
    }
    if (fields.deleted !== undefined) {
      row.deleted = fields.deleted
    }
    if (store && store.note) {
      row.note = store.note
    }
    row.meta = { created: at, updated: at }
    if (fields.owner) {
      row.meta.owner = fields.owner
      row.meta.owner_collection = fields.owner_collection
    }
    return row
  }

  // Rows are written without holding up the caller. A failed write is
  // reported and never fails the change it describes.
  function write (rows) {
    rows = rows.filter(Boolean)
    if (rows.length === 0) {
      return
    }
    const report = (err, failed) => {
      try {
        errorHandler(err, failed)
      } catch (handlerErr) {
        console.error(handlerErr)
      }
    }
    const promise = (async () => {
      const auditDb = router.db.audit_log
      if (!auditDb) {
        return report(new Error('the audit_log collection does not exist'), rows)
      }
      // A failed batch is reported and the rest are still written.
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        const batch = rows.slice(i, i + INSERT_BATCH)
        try {
          if (auditDb.createMany && batch.length > 1) {
            await auditDb.createMany(batch)
          } else {
            for (const row of batch) {
              await auditDb.create(row)
            }
          }
        } catch (err) {
          report(err, batch)
        }
      }
    })()
    pending.add(promise)
    promise.finally(() => pending.delete(promise))
  }

  function updateRow (collectionId, id, before, after) {
    if (!after) {
      return null
    }
    const documentId = after._id ?? id
    if (!before) {
      return buildRow(collectionId, documentId, 'create', ownerOf(collectionId, after))
    }
    const changes = diff(before, after, rulesFor(collectionId))
    if (changes.length === 0) {
      return null
    }
    return buildRow(collectionId, documentId, 'update', { changes, ...ownerOf(collectionId, after) })
  }

  function rowsFromReturned (collectionId, result) {
    return result.rows.map(({ id, before, after, owner, owner_collection }) => {
      const oldDoc = result.paths ? fromValues(before, result.paths) : before
      const newDoc = result.paths ? fromValues(after, result.paths) : after
      const changes = diff(oldDoc, newDoc, rulesFor(collectionId))
      if (changes.length === 0) {
        return null
      }
      const ownerFields = configs[collectionId] && configs[collectionId].owners && owner ? { owner, owner_collection } : {}
      return buildRow(collectionId, id, 'update', { changes, ...ownerFields })
    })
  }

  function wrap (collectionId, db) {
    const wrapped = { ...db }

    wrapped.create = async function (data) {
      const id = await db.create(data)
      if (enabledFor(collectionId)) {
        write([buildRow(collectionId, id, 'create', ownerOf(collectionId, data))])
      }
      return id
    }

    wrapped.update = async function (id, data) {
      if (!enabledFor(collectionId)) {
        return db.update(id, data)
      }
      let before
      let result
      if (db.updateReturningOld) {
        const returned = await db.updateReturningOld(id, data)
        before = returned.old
        result = returned.data
      } else {
        before = await db.get(id).catch(() => undefined)
        result = await db.update(id, data)
      }
      write([updateRow(collectionId, id, before, data)])
      return result
    }

    wrapped.updateWithQuerySingle = async function (id, update, options) {
      if (!enabledFor(collectionId)) {
        return db.updateWithQuerySingle(id, update, options)
      }
      const paths = touchedPaths(update)
      if (db.updateWithQuerySingleReturning) {
        const result = await db.updateWithQuerySingleReturning(id, update, paths)
        write(rowsFromReturned(collectionId, result))
        return { matchedCount: result.matchedCount }
      }
      const before = await db.get(id).catch(() => undefined)
      const result = await db.updateWithQuerySingle(id, update, options)
      if (result.matchedCount) {
        const after = await db.get(id).catch(() => undefined)
        const oldDoc = paths ? pick(before, paths) : before
        const newDoc = paths ? pick(after, paths) : after
        const changes = diff(oldDoc, newDoc, rulesFor(collectionId))
        if (changes.length) {
          write([buildRow(collectionId, id, 'update', { changes, ...ownerOf(collectionId, after) })])
        }
      }
      return result
    }

    wrapped.updateWithQuery = async function (query, update, options) {
      if (!enabledFor(collectionId)) {
        return db.updateWithQuery(query, update, options)
      }
      const paths = touchedPaths(update)
      if (db.updateWithQueryReturning) {
        const result = await db.updateWithQueryReturning(query, update, paths)
        write(rowsFromReturned(collectionId, result))
        return { matchedCount: result.matchedCount }
      }
      const beforeDocs = await db.find(query)
      const result = await db.updateWithQuery(query, update, options)
      const ids = beforeDocs.map((doc) => doc._id)
      const afterDocs = ids.length ? await db.find({ _id: { $in: ids } }) : []
      const afterById = new Map(afterDocs.map((doc) => [String(doc._id), doc]))
      write(beforeDocs.map((before) => {
        const after = afterById.get(String(before._id))
        if (!after) {
          return null
        }
        const changes = diff(paths ? pick(before, paths) : before, paths ? pick(after, paths) : after, rulesFor(collectionId))
        return changes.length ? buildRow(collectionId, after._id, 'update', { changes, ...ownerOf(collectionId, after) }) : null
      }))
      return result
    }

    wrapped.delete = async function (id) {
      if (!enabledFor(collectionId)) {
        return db.delete(id)
      }
      let before
      let result
      if (db.deleteReturning) {
        const returned = await db.deleteReturning(id)
        before = returned.old
        result = returned.result
      } else {
        before = await db.get(id).catch(() => undefined)
        result = await db.delete(id)
      }
      write([buildRow(collectionId, id, 'delete', {
        deleted: scrub(before, [], rulesFor(collectionId)),
        ...ownerOf(collectionId, before),
      })])
      return result
    }

    return wrapped
  }

  // Writes rows by hand, for raw SQL or actions that are not a document
  // write. Takes one entry or a list; a list is written as one insert.
  function log (entries) {
    if (!isOn()) {
      return []
    }
    const list = Array.isArray(entries) ? entries : [entries]
    const rows = list.map(({ collection, document_id, action = 'update', before, after, changes, owner, owner_collection }) => {
      const rules = rulesFor(collection)
      const fields = { owner, owner_collection }
      if (action === 'delete') {
        fields.deleted = scrub(before, [], rules)
      } else if (action === 'update') {
        fields.changes = changes || diff(before, after, rules)
        if (fields.changes.length === 0) {
          return null
        }
      }
      return buildRow(collection, document_id, action, fields)
    }).filter(Boolean)
    write(rows)
    return rows
  }

  function run (fields, fn) {
    return context.run(fields, fn)
  }

  function note (text) {
    context.set({ note: text })
  }

  // Resolves once every row started so far has been written or failed. Call
  // it before the process exits, or rows still in flight are lost.
  async function flush () {
    while (pending.size) {
      await Promise.all([...pending])
    }
  }

  function setErrorHandler (fn) {
    errorHandler = fn
  }

  return {
    run,
    set: context.set,
    note,
    log,
    bind: context.bind,
    flush,
    current: context.current,
    setErrorHandler,
    middleware: function auditContext (req, res, next) {
      return isOn() ? context.middleware(req, res, next) : next()
    },
    configure,
    wrap,
    isEnabled: enabledFor,
  }
}

module.exports.touchedPaths = touchedPaths
