const debug = require('debug')('expressa')
const MongoQS = require('mongo-querystring')
const safeRegex = require('safe-regex')

const util = require('../util')
const queryStringParser = new MongoQS({})

// Operators that must not be accepted from an HTTP request. $where and
// $function compile into executable JavaScript. $expr is an aggregation
// expression that can reference any document field (including password)
// and is too powerful for untrusted query strings. Trusted server-side
// callers of db.<collection>.find() may still use them.
// See GHSA-vx6m-5p2v-fcvg.
const CODE_EXECUTION_OPERATORS = ['$where', '$function', '$expr']

// Walks the whole query rather than only its top level, so an operator nested
// inside $and/$or/$nor/$elemMatch is found too. Iterative on purpose: a
// deeply nested query from an untrusted client should not be able to exhaust
// the stack. Returns the offending operator, or undefined if there is none.
function findCodeExecutionOperator (query) {
  const pending = [query]
  while (pending.length > 0) {
    const value = pending.pop()
    if (value === null || typeof value !== 'object') {
      continue
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        pending.push(entry)
      }
      continue
    }
    for (const key of Object.keys(value)) {
      if (CODE_EXECUTION_OPERATORS.includes(key)) {
        return key
      }
      pending.push(value[key])
    }
  }
  return undefined
}

// A user-supplied $regex (or RegExp) value is evaluated by the query engine
// against stored documents. A catastrophic-backtracking pattern can block the
// event loop for a long time (ReDoS), so reject patterns that safe-regex flags
// as unsafe before the query runs. Walks the whole query so a $regex nested in
// $and/$or/$elemMatch is checked too; iterative to avoid stack exhaustion.
function findUnsafeRegex (query) {
  const pending = [query]
  while (pending.length > 0) {
    const value = pending.pop()
    if (value === null || typeof value !== 'object') {
      continue
    }
    if (value instanceof RegExp) {
      if (!safeRegex(value)) {
        return value.source
      }
      continue
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        pending.push(entry)
      }
      continue
    }
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (key === '$regex' && (typeof child === 'string' || child instanceof RegExp)) {
        if (!safeRegex(child)) {
          return child instanceof RegExp ? child.source : child
        }
      }
      pending.push(child)
    }
  }
  return undefined
}

function isPasswordFieldName (name) {
  return name === 'password' || name.startsWith('password.')
}

// Password hashes are stripped from documents unless the caller has
// "<collection>: view hashed passwords". Filtering or sorting on password
// would still let them recover the hash (or whether it matches a guess).
function referencesPasswordField (query) {
  const pending = [query]
  while (pending.length > 0) {
    const value = pending.pop()
    if (value === null || typeof value === 'undefined') {
      continue
    }
    if (typeof value === 'string') {
      // Mongo field paths in $expr / aggregation-style operators
      if (value === '$password' || value.startsWith('$password.')) {
        return true
      }
      continue
    }
    if (typeof value !== 'object') {
      continue
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        pending.push(entry)
      }
      continue
    }
    for (const key of Object.keys(value)) {
      if (isPasswordFieldName(key)) {
        return true
      }
      pending.push(value[key])
    }
  }
  return false
}

function orderbyReferencesPassword (orderby) {
  if (!orderby) {
    return false
  }
  for (const ordering of orderby) {
    const field = Array.isArray(ordering) ? ordering[0] : ordering
    if (typeof field === 'string' && isPasswordFieldName(field)) {
      return true
    }
  }
  return false
}

function assertValidCollection(req) {
  if (!req.db[req.params.collection]) {
    throw new util.ApiError(404, 'unknown collection')
  }
}

// Document ids become filesystem paths in the file store, so an id with a
// path separator or '..' could escape the collection directory. Reject those
// before they reach any storage adapter.
function assertSafeDocumentId (id) {
  if (typeof id !== 'string' ||
      id.length === 0 ||
      id.includes('/') ||
      id.includes('\\') ||
      id.includes('\0') ||
      id.split(/[\\/]/).includes('..') ||
      id === '..' ||
      id === '.') {
    throw new util.ApiError(400, 'invalid document id')
  }
}

async function validateDocumentOwner(req, doc) {
  if (!doc.meta.owner_collection) {
    throw new util.ApiError(417, 'no owner_collection for owner found')
  }
  util.validateSchemaProperty(req.params.collection, 'meta.owner_collection', doc.meta.owner_collection)
  if (!(doc._id === doc.meta.owner && req.params.collection === doc.meta.owner_collection)) {
    const count = await req.db[doc.meta.owner_collection].count({ _id: doc.meta.owner }, undefined, 1)
    if (!count) {
      throw new util.ApiError(417, 'invalid owner')
    }
  }
  util.validateSchemaProperty(doc.meta.owner_collection, 'meta.owner', doc.meta.owner)
}

async function setDocumentOwner(req, doc) {
  const schema = await req.db.collection.get(req.params.collection)
  if (schema.documentsHaveOwners) {
    util.addIdIfMissing(doc)
    doc.meta ??= {}
    if (req.uid) {
      // request done by logged in user
      if (!doc.meta.owner) {
        // no owner - make logged in user as owner
        doc.meta.owner = req.user._id
        doc.meta.owner_collection = req.ucollection
      } else {
        if (!req.hasPermission(`${req.params.collection}: modify owner`)) {
          // has an owner - but if no permission to modify owner then override owner to logged in user
          doc.meta.owner = req.user._id
          doc.meta.owner_collection = req.ucollection
        }
      }
    } else {
      // request done by NOT logged in user
      if (schema.enableLogin) {
        // is a user/login collection so make self owner
        doc.meta.owner = doc._id
        doc.meta.owner_collection = req.params.collection
      } else {
        // is a normal collection
        debug('unable to find valid owner')
      }
    }
    if (doc.meta.owner) {
      await validateDocumentOwner(req, doc)
    }
  }
}

exports.getSchema = async function (req) {
  const collection = await req.db.collection.get(req.params.collection)
  await util.notify('get', req, 'schemas', collection)
  return collection.schema
}

exports.get = async function (req) {
  assertValidCollection(req)
  if (typeof req.db[req.params.collection] === 'undefined') {
    throw new util.ApiError(404, 'unknown collection')
  }

  const fields = req.query.fields ? JSON.parse(req.query.fields) : null

  let data, query
  if (req.query.query) {
    query = JSON.parse(req.query.query)
    if (!req.getSetting('allow_where_in_api')) {
      const operator = findCodeExecutionOperator(query)
      if (operator) {
        throw new util.ApiError(400, `${operator} is not allowed in the query parameter`)
      }
    }
  }
  else {
    const { skip, offset, limit, page, pageitems, pagemetadisable, orderby, ...params } = req.query // eslint-disable-line no-unused-vars
    delete params.fields
    query = queryStringParser.parse(params)
  }
  const unsafeRegex = findUnsafeRegex(query)
  if (unsafeRegex) {
    throw new util.ApiError(400, 'unsafe regular expression in query')
  }
  if (req.query.orderby) {
    req.query.orderby = JSON.parse(req.query.orderby)
    req.query.orderby = util.normalizeOrderBy(req.query.orderby)
  }

  if (req.uid) {
    // scenario where logged in user can only retrieve own docs
    if (!req.hasPermission(`${req.params.collection}: view`) && req.hasPermission(`${req.params.collection}: view own`)) {
      query['meta.owner'] = req.uid
      // if fields is null then all fields are requested
      if (fields) fields['meta.owner'] = 1
    }
  }

  // Collection-level read authorization, enforced BEFORE the query (and, in the
  // paged path, the COUNT) runs. Previously authorization happened only in the
  // per-document 'get' listener, which fires once per returned row: a query
  // that matched nothing returned 200 [] while a query that matched a row threw
  // 401, turning this endpoint into a boolean search oracle. An unauthenticated
  // caller could extract any field of any collection (e.g. settings.jwt_secret,
  // then forge an admin token) character by character via $regex. Fail closed
  // unless the caller has a read capability for this collection; per-document
  // listeners below still filter/veto individual rows for authorized callers.
  const canView = req.hasPermission(`${req.params.collection}: view`)
  const canViewOwn = !!req.uid && req.hasPermission(`${req.params.collection}: view own`)
  // 'collection: view relevant' force-allows reading individual 'collection'
  // documents the caller can otherwise view (see viewRelevantCollections).
  const canViewRelevant = req.params.collection === 'collection' && req.hasPermission('collection: view relevant')
  if (!canView && !canViewOwn && !canViewRelevant) {
    throw new util.ApiError(401, 'You do not have permission to perform this action.')
  }

  const collectionMeta = await req.db.collection.get(req.params.collection)
  if (collectionMeta.enableLogin && !req.hasPermission(`${req.params.collection}: view hashed passwords`)) {
    if (referencesPasswordField(query) || orderbyReferencesPassword(req.query.orderby)) {
      throw new util.ApiError(400, 'password is a protected field')
    }
  }

  if (req.query.page != null) {
    req.query.page = parseInt(req.query.page)
    if (req.query.page <= 0) {
      throw new util.ApiError(400, 'invalid page number')
    }
    req.query.pageitems = parseInt(req.query.pageitems) || parseInt(req.query.limit) || 10
    req.query.offset = util.getDatabaseOffset(req.query.page, req.query.pageitems)
    req.query.orderby = util.orderByForPagedRequests(req.query.orderby)
    delete req.query.limit
    delete req.query.skip
    let pageData, totalItems
    if (req.query.pagemetadisable) {
      // a way to skip the extra count database call, but lose additional page detail
      pageData = await req.db[req.params.collection].find(query, req.query.offset, req.query.pageitems, req.query.orderby, fields)
    }
    else {
      // this is default - full detail
      [pageData, totalItems] = await Promise.all([
        req.db[req.params.collection].find(query, req.query.offset, req.query.pageitems, req.query.orderby, fields),
        req.db[req.params.collection].count(query)
      ])
    }
    await Promise.all(pageData.map((doc) => util.notify('get', req, req.params.collection, doc)))
    data = util.createPagePagination(pageData, req.query.page, req.query.pageitems, totalItems)
  }
  else {
    if (req.query.limit) {
      req.query.limit = parseInt(req.query.limit)
    }
    if (req.query.skip) {
      req.query.offset = parseInt(req.query.skip)
      delete req.query.skip
    }
    else if (req.query.offset) {
      req.query.offset = parseInt(req.query.offset)
    }
    data = await req.db[req.params.collection].find(query, req.query.offset, req.query.limit, req.query.orderby, fields)
    await Promise.all(data.map((doc) => util.notify('get', req, req.params.collection, doc)))
  }

  await util.notify('getpresend', req, req.params.collection, data)
  return data
}

exports.insert = async function (req) {
  assertValidCollection(req)
  const data = req.body
  req.customResponseData = req.customResponseData || {}
  await util.notify('post', req, req.params.collection, data)
  await setDocumentOwner(req, data)
  const id = await req.db[req.params.collection].create(data)
  await util.notify('changed', req, req.params.collection, data)
  return {
    status: 'OK',
    id: id,
    ...req.customResponseData,
  }
}

exports.getById = async function (req) {
  assertValidCollection(req)
  assertSafeDocumentId(req.params.id)
  const fields = req.query.fields ? JSON.parse(req.query.fields) : null
  const data = await req.db[req.params.collection].get(req.params.id, fields)
  await util.notify('get', req, req.params.collection, data)
  await util.notify('getpresend', req, req.params.collection, data)
  return data
}

exports.replaceById = async function (req) {
  assertValidCollection(req)
  assertSafeDocumentId(req.params.id)
  req.customResponseData = req.customResponseData || {}
  const data = req.body
  let oldDoc = {}
  try {
    oldDoc = await req.db[req.params.collection].get(req.params.id)
  } catch (error) {
    // happens when new documents are created via a PUT
    oldDoc = { meta: { owner: req.user._id, owner_collection: 'users' } }
    data._id = req.params.id.trim()
    await setDocumentOwner(req, data)
  }
  if (data._id) {
    data._id = data._id.trim()
    // All permission and ownership checks key off req.params.id (the URL id),
    // but the document is persisted under data._id. If the two diverge, a
    // caller authorized to write their own document could overwrite any other
    // document by pointing the body _id elsewhere (CWE-639). Require them to
    // match so the authorized id and the written id are always the same doc.
    if (data._id !== req.params.id.trim()) {
      throw new util.ApiError(400, '_id in body must match the id in the URL')
    }
  } else {
    data._id = req.params.id.trim()
  }
  data.meta = data.meta || {}
  data.meta.created = (oldDoc.meta || {}).created
  if (data.meta.owner !== oldDoc.meta.owner || data.meta.owner_collection !== oldDoc.meta.owner_collection) {
    if (req.hasPermission(`${req.params.collection}: modify owner`)) {
      if (oldDoc.meta.owner) {
        await validateDocumentOwner(req, data)
      }
    } else {
      debug('attempting to change document owner.')
      data.meta.owner = oldDoc.meta.owner
      data.meta.owner_collection = oldDoc.meta.owner_collection
    }
  }
  await util.notify('put', req, req.params.collection, data)
  await req.db[req.params.collection].update(req.params.id, data)
  await util.notify('changed', req, req.params.collection, data)
  return {
    status: 'OK',
    id: data._id,
    ...req.customResponseData,
  }
}

exports.updateById = async function (req) {
  assertValidCollection(req)
  assertSafeDocumentId(req.params.id)
  req.customResponseData = req.customResponseData || {}
  const modifier = req.body

  const doc = await req.db[req.params.collection].get(req.params.id)
  const owner = doc.meta && doc.meta.owner
  const ownerCollection = doc.meta && doc.meta.owner_collection
  util.mongoUpdate(doc, modifier)
  const newOwner = doc.meta && doc.meta.owner
  const newOwnerCollection = doc.meta && doc.meta.owner_collection
  if (owner !== newOwner || ownerCollection !== newOwnerCollection) {
    if (req.hasPermission(`${req.params.collection}: modify owner`)) {
      if (owner) {
        await validateDocumentOwner(req, doc)
      }
    } else {
      debug('attempting to change document owner.')
      doc.meta.owner = owner
      doc.meta.owner_collection = ownerCollection
    }
  }
  if (doc._id) {
    doc._id = doc._id.trim()
    // The document is fetched and authorized by req.params.id but written
    // under doc._id. A modifier such as {$set:{_id: <other>}} would otherwise
    // redirect the write to a different document the caller may not edit
    // (CWE-639), so reject any modifier that changes the id.
    if (doc._id !== req.params.id.trim()) {
      throw new util.ApiError(400, 'modifying _id is not allowed')
    }
  } else {
    throw new util.ApiError(400, '_id property is required')
  }
  req.body = doc
  await util.notify('put', req, req.params.collection, doc)
  await req.db[req.params.collection].update(req.params.id, req.body)
  await util.notify('changed', req, req.params.collection, req.body)
  // Return the updated document only to a caller who may actually read it.
  // Otherwise a user with "edit" (but not "view") could exfiltrate any
  // document by sending an empty modifier, and this return value also bypasses
  // the 'get'/'getpresend' listeners that redact fields on a normal read.
  const docOwnedByCaller = doc.meta && doc.meta.owner && doc.meta.owner === req.uid
  const canViewResult = req.hasPermission(`${req.params.collection}: view`) ||
    (docOwnedByCaller && req.hasPermission(`${req.params.collection}: view own`))
  if (!canViewResult) {
    return {
      status: 'OK',
      id: doc._id,
      ...req.customResponseData,
    }
  }
  return {
    ...doc,
    ...req.customResponseData,
  }
}

exports.deleteById = async function (req) {
  assertValidCollection(req)
  assertSafeDocumentId(req.params.id)
  req.customResponseData = req.customResponseData || {}
  const doc = await req.db[req.params.collection].get(req.params.id)
  await util.notify('delete', req, req.params.collection, doc)

  await req.db[req.params.collection].delete(req.params.id)
  await util.notify('deleted', req, req.params.collection, doc)
  return {
    status: 'OK',
    ...req.customResponseData,
  }
}
