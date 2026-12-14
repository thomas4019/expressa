const path = require('path')
const Store = require('jfs')
const debug = require('debug')('expressa')
const { promisify } = require('util')
Store.prototype.allAsync = promisify(Store.prototype.all)
Store.prototype.getAsync = promisify(Store.prototype.get)
Store.prototype.saveAsync = promisify(Store.prototype.save)

const util = require('../util')

module.exports = function (settings, collection) {
  const baseDir = (settings.file_storage_path || 'data') + '/' + collection
  const store = new Store(baseDir, {
    pretty: true,
    saveId: '_id'
  })

  // Defense in depth against path traversal: confine every id to baseDir so
  // the adapter stays safe even if a caller skips the controller's check.
  const resolvedBase = path.resolve(baseDir)
  function assertWithinCollection (id) {
    const resolved = path.resolve(resolvedBase, id + '.json')
    if (resolved !== path.join(resolvedBase, id + '.json') ||
        (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep))) {
      throw new util.ApiError(400, 'invalid document id')
    }
  }

  return {
    init: function () {},
    all: async function () {
      return this.find({})
    },
    find: async function (query, offset, limit, orderby, fields) {
      const data = await store.allAsync()
      const arr = Object.keys(data).map(function (id) {
        return data[id]
      })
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
      if (matches) { // prevent store from being modified
        matches = matches.map(function (m) {
          return util.clone(m)
        })
      } // prevent store from being modified
      if (fields) {
        matches = matches.map((doc) => util.mongoProject(doc, fields))
      }
      return matches
    },
    count: async function(...params) {
      return (await this.find(...params)).length
    },
    get: async function (id, fields) {
      assertWithinCollection(id)
      try {
        let data = await store.getAsync(id)
        if (data) {
          data = util.clone(data) // prevent store from getting modified
        }
        if (fields) {
          data = util.mongoProject(data, fields)
        }
        return data
      } catch (err) {
        debug(collection + ' ' + id)
        throw new util.ApiError(404, 'document not found')
      }
    },
    exists: async function (id) {
      try {
        await store.getAsync(id)
        return true
      } catch (err) {
        return false
      }
    },
    create: async function (data) {
      data = util.sortObjectKeys(data)
      util.addIdIfMissing(data)
      const id = data._id
      assertWithinCollection(id)
      const existing = await this.exists(id)
      if (existing) {
        throw new util.ApiError(409, 'document already exists')
      }
      await store.saveAsync(id, data)
      return id
    },
    update: async function (id, data) {
      data._id = data._id || id
      assertWithinCollection(data._id)
      data = util.sortObjectKeys(data)
      await store.saveAsync(data._id, data)
      if (data._id !== id) {
        if (id != null) {
          assertWithinCollection(id)
        }
        await store.delete(id)
      }
      return data
    },
    // eslint-disable-next-line no-unused-vars
    updateWithQuery: async function (query, update, options) {
      const data = await store.allAsync()
      const arr = Object.keys(data).map((id) => ({ _id: id, ...data[id]}) )
      const matches = util.mongoSearch(arr, query)
      const promises = matches.map((doc) => {
        util.mongoUpdate(doc, update)
        return store.saveAsync(doc._id, doc)
      })
      await Promise.all(promises)
      return {
        matchedCount: promises.length
      }
    },
    // eslint-disable-next-line no-unused-vars
    updateWithQuerySingle: async function (id, update, options) {
      assertWithinCollection(id)
      try {
        const doc = await store.getAsync(id)
        if (!doc) {
          return {
            matchedCount: 0
          }
        }
        util.mongoUpdate(doc, update)
        await store.saveAsync(id, doc)
        return {
          matchedCount: 1
        }
      } catch (err) {
        return {
          matchedCount: 0
        }
      }
    },
    delete: async function (id) {
      assertWithinCollection(id)
      await this.get(id) // to check if exists
      await store.delete(id)
    }
  }
}
