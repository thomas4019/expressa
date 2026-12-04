/* eslint no-unused-vars: ["error", { "args": "none" }] */
const util = require('../util')

// The store keeps its own copies and hands out copies, so a caller changing
// a document it was given cannot change what is stored without saving it.
module.exports = function (settings, collection) {
  const store = {}

  return {
    type: 'memory',
    init: async function () {},
    all: async function () {
      return this.find({})
    },
    find: async function (query, offset, limit, orderby, fields) {
      const arr = Object.values(store)
      let matches = util.mongoSearch(arr, query)
      if (orderby) {
        matches = util.orderBy(matches, orderby)
      }
      if (typeof offset !== 'undefined' && typeof limit !== 'undefined') {
        matches = matches.slice(offset, offset + limit)
      } else if (typeof offset !== 'undefined') {
        matches = matches.slice(offset)
      } else if (typeof limit !== 'undefined') {
        matches = matches.slice(0, limit)
      }
      if (fields) {
        matches = matches.map((doc) => util.mongoProject(doc, fields))
      }
      return matches.map((doc) => structuredClone(doc))
    },
    // Counts without copying, unlike find.
    count: async function(query, offset, limit) {
      let total = util.mongoSearch(Object.values(store), query).length
      if (typeof offset !== 'undefined') {
        total = Math.max(0, total - offset)
      }
      return typeof limit !== 'undefined' ? Math.min(total, limit) : total
    },
    get: async function (id, fields) {
      if (!store[id]) {
        throw new util.ApiError(404, 'document not found')
      }
      let doc = util.clone(store[id])
      if (fields) {
        doc = util.mongoProject(doc, fields)
      }
      return doc
    },
    create: async function (data) {
      util.addIdIfMissing(data)
      const id = data._id
      if (store[id]) {
        throw new util.ApiError(409, 'document already exists')
      }
      store[id] = structuredClone(data)
      return id
    },
    update: async function (id, data) {
      data._id = data._id || id
      store[id] = structuredClone(data)
      return data
    },
    // Designed to match Mongo
    // https://docs.mongodb.com/manual/reference/method/db.collection.updateMany/
    updateWithQuery: async function (query, update, options) {
      const arr = Object.keys(store).map((id) => ({ _id: id, ...store[id] }))
      const matches = util.mongoSearch(arr, query).map((doc) => structuredClone(doc))
      matches.forEach((doc) => {
        util.mongoUpdate(doc, update)
        store[doc._id] = doc
      })
      return {
        matchedCount: matches.length
      }
    },
    updateWithQuerySingle: async function (id, update, options) {
      if (!store[id]) {
        return {
          matchedCount: 0
        }
      }
      const doc = { _id: id, ...structuredClone(store[id]) }
      util.mongoUpdate(doc, update)
      store[id] = doc
      return {
        matchedCount: 1
      }
    },
    delete: async function (id) {
      if (store[id]) {
        delete store[id]
      } else {
        throw new util.ApiError(404, 'document not found')
      }
    }
  }
}
