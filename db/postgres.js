const util = require('../util')

module.exports = function (settings, collectionId, collection) {
  const pool = util.getPgPool(settings.postgresql_uri)
  const idType = collection && collection.plainStringIds ? 'text' : 'uuid'

  // Runs a mongo-style update and returns, for each changed row, the values
  // before and after. With paths, only those paths come back, each as
  // [value] when present (a JSON null included) or null when missing;
  // otherwise the whole documents do. The old row is read under lock in the
  // same statement, so there is no extra round trip.
  async function updateReturning (where, params, update, paths) {
    const updateSql = util.mongoToPostgresUpdate(collectionId, update)
    const values = params.slice()
    let returning = `old.old_data AS before, ${collectionId}.data AS after`
    if (paths) {
      const refs = paths.map((path) => {
        values.push(path.split('.'))
        return `$${values.length}::text[]`
      })
      // #> gives SQL NULL for a missing path and JSON null for a null value.
      const present = (doc, ref) => `CASE WHEN ${doc} #> ${ref} IS NULL THEN NULL ELSE jsonb_build_array(${doc} #> ${ref}) END`
      returning = `jsonb_build_array(${refs.map((ref) => present('old.old_data', ref)).join(', ')}) AS before, ` +
        `jsonb_build_array(${refs.map((ref) => present(`${collectionId}.data`, ref)).join(', ')}) AS after`
    }
    const result = await pool.query(
      `WITH old AS (SELECT id AS old_id, data AS old_data FROM ${collectionId} ${where} FOR UPDATE) ` +
      `UPDATE ${collectionId} SET data=${updateSql} FROM old WHERE ${collectionId}.id = old.old_id ` +
      `RETURNING ${collectionId}.id AS id, ${returning}, ` +
      `${collectionId}.data->'meta'->>'owner' AS owner, ${collectionId}.data->'meta'->>'owner_collection' AS owner_collection`,
      values
    )
    return {
      matchedCount: result.rowCount,
      rows: result.rows,
      paths,
    }
  }

  return {
    init: async function () {
      if (collection.plainStringIds) {
        await pool.query('CREATE TABLE IF NOT EXISTS ' + collectionId + ' (id text primary key, data jsonb)')
      } else {
        await pool.query('CREATE TABLE IF NOT EXISTS ' + collectionId + ' (id uuid primary key, data jsonb)')
      }
    },
    all: async function () {
      return this.find({})
    },
    find: async function (rawQuery, offset, limit, orderby, fields) {
      const pgSelect = util.mongoToPostgresSelect(collectionId, fields)
      const pgWhere = util.mongoToPostgresWhere(collectionId, rawQuery)
      let query = 'SELECT ' + pgSelect + ' FROM ' + collectionId + (pgWhere ? ' WHERE ' + pgWhere : '')
      if (typeof orderby !== 'undefined') {
        query += ' ORDER BY '
        query += util.mongoToPostgresOrderBy(collectionId, orderby)
      }
      if (typeof offset !== 'undefined') {
        query += ' OFFSET ' + offset
      }
      if (typeof limit !== 'undefined') {
        query += ' LIMIT ' + limit
      }
      const result = await pool.query(query)
      return result.rows.map((row) => row.data)
    },
    count: async function(rawQuery, offset, limit) {
      const pgWhere = util.mongoToPostgresWhere(collectionId, rawQuery)
      let query = 'SELECT COUNT(*) FROM ' + collectionId + (pgWhere ? ' WHERE ' + pgWhere : '')
      if (typeof offset !== 'undefined') {
        query += ' OFFSET ' + offset
      }
      if (typeof limit !== 'undefined') {
        query += ' LIMIT ' + limit
      }
      const result = await pool.query(query)
      return parseInt(result.rows[0].count)
    },
    get: async function (id, fields) {
      const pgSelect = util.mongoToPostgresSelect(collectionId, fields)
      const result = await pool.query(`SELECT ${pgSelect} FROM ${collectionId} WHERE id = $1`, [id])
      if (result.rowCount === 0) {
        throw new util.ApiError(404, 'document not found')
      }
      return result.rows[0].data
    },
    create: async function (data) {
      util.addIdIfMissing(data)
      try {
        await pool.query('INSERT INTO ' + collectionId + ' (id, data) VALUES ($1, $2)', [data._id, data])
      } catch (e) {
        if (e.message.includes('duplicate key')) {
          throw new util.ApiError(409, 'document already exists')
        }
        throw e
      }
      return data._id
    },
    update: async function (id, data) {
      if (typeof data._id === 'undefined') {
        data._id = id
      }
      const result = await pool.query('UPDATE ' + collectionId + ' SET data=$2,id=$3 WHERE id=$1', [id, data, data._id])
      if (result.rowCount === 0) {
        throw new util.ApiError(404, 'document not found')
      }
      return data
    },
    // eslint-disable-next-line no-unused-vars
    updateWithQuery: async function (query, update, options) {
      const pgWhere = util.mongoToPostgresWhere(collectionId, query)
      const updateSql = util.mongoToPostgresUpdate(collectionId, update)
      const result = await pool.query('UPDATE ' + collectionId + ' SET data=' + updateSql + ' WHERE ' + pgWhere)
      return {
        matchedCount: result.rowCount
      }
    },
    // eslint-disable-next-line no-unused-vars
    updateWithQuerySingle: async function (id, update, options) {
      const updateSql = util.mongoToPostgresUpdate(collectionId, update)
      const result = await pool.query('UPDATE ' + collectionId + ' SET data=' + updateSql + ' WHERE id=$1', [id])
      return {
        matchedCount: result.rowCount
      }
    },
    delete: async function (id) {
      const result = await pool.query('DELETE FROM ' + collectionId + ' WHERE id=$1', [id])
      if (result.rowCount === 0) {
        throw new util.ApiError(404, 'document not found')
      }
      return 'OK'
    },
    // The methods below are used by the audit trail. Each behaves like its
    // plain counterpart and also returns the old values.
    updateReturningOld: async function (id, data) {
      if (typeof data._id === 'undefined') {
        data._id = id
      }
      const result = await pool.query(
        `WITH old AS (SELECT id AS old_id, data AS old_data FROM ${collectionId} WHERE id = $1 FOR UPDATE) ` +
        `UPDATE ${collectionId} SET data = $2, id = $3 FROM old WHERE ${collectionId}.id = old.old_id RETURNING old.old_data`,
        [id, data, data._id]
      )
      if (result.rowCount === 0) {
        throw new util.ApiError(404, 'document not found')
      }
      return { data, old: result.rows[0].old_data }
    },
    updateWithQueryReturning: async function (query, update, paths) {
      const pgWhere = util.mongoToPostgresWhere(collectionId, query)
      return updateReturning('WHERE ' + pgWhere, [], update, paths)
    },
    updateWithQuerySingleReturning: async function (id, update, paths) {
      return updateReturning('WHERE id = $1', [id], update, paths)
    },
    deleteReturning: async function (id) {
      const result = await pool.query(`DELETE FROM ${collectionId} WHERE id = $1 RETURNING data`, [id])
      if (result.rowCount === 0) {
        throw new util.ApiError(404, 'document not found')
      }
      return { result: 'OK', old: result.rows[0].data }
    },
    createMany: async function (docs) {
      docs.forEach((doc) => util.addIdIfMissing(doc))
      await pool.query(
        `INSERT INTO ${collectionId} (id, data) SELECT (x->>'_id')::${idType}, x FROM jsonb_array_elements($1::jsonb) AS x`,
        [JSON.stringify(docs)]
      )
      return docs.map((doc) => doc._id)
    }
  }
}
