const request = require('supertest')
const chai = require('chai')
const expect = chai.expect
const testutils = require('./testutils')
const { diff, compileRules } = require('../audit/diff')
const { touchedPaths } = require('../audit')
const { app, api } = testutils

// A cached collection keeps a memory copy in front of its storage.
const storages = [
  { label: 'memory', storage: 'memory' },
  { label: 'file', storage: 'file' },
  { label: 'cached file', storage: 'file', cacheInMemory: true },
]
if (process.env.TEST_POSTGRES) {
  storages.push({ label: 'postgres', storage: 'postgres' })
}

// Key order differs between storage types (the file store sorts keys).
function byField (changes) {
  return changes.slice().sort((a, b) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0))
}

async function rowsFor (documentId) {
  await api.audit.flush()
  const rows = await api.db.audit_log.find({ document_id: String(documentId) })
  return rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq))
}

describe('audit trail', function () {
  // Off unless an app turns it on.
  before(function () {
    api.settings.audit_enabled = true
  })

  after(function () {
    delete api.settings.audit_enabled
  })

  before(async function () {
    const token = await testutils.getUserWithPermissions(api, 'collection: create')
    await request(app)
      .post('/collection')
      .set('x-access-token', token)
      .send({
        _id: 'audit_log',
        schema: { type: 'object', properties: {} },
        storage: process.env.TEST_POSTGRES ? 'postgres' : 'memory',
        documentsHaveOwners: true,
      })
      .expect(200)
  })

  storages.forEach(function ({ label, storage, cacheInMemory }) {
    describe(`on ${label} storage`, function () {
      const name = `audit${label.replace(' ', '')}`
      let db
      let token
      let userId

      before(async function () {
        const adminToken = await testutils.getUserWithPermissions(api, 'collection: create')
        await request(app)
          .post('/collection')
          .set('x-access-token', adminToken)
          .send({
            _id: name,
            schema: {
              type: 'object',
              properties: {
                _id: { type: 'string' },
                title: { type: 'string' },
                secret: { type: 'string' },
                views: { type: 'number' },
                status: { type: 'string' },
                tag: { type: 'string' },
                counter: { type: 'number' },
                items: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} } },
                profile: { type: 'object', additionalProperties: true, properties: {} },
              }
            },
            storage,
            cacheInMemory: Boolean(cacheInMemory),
            documentsHaveOwners: true,
            audit: {
              enabled: true,
              mask: ['secret', 'profile.*.number'],
              skip: ['views'],
            },
          })
          .expect(200)
        db = api.db[name]
        token = await testutils.getUserWithPermissions(api, [`${name}: create`, `${name}: view`, `${name}: edit`, `${name}: delete`])
        const me = await request(app).get('/users/me').set('x-access-token', token).expect(200)
        userId = me.body._id
      })

      let id

      it('records a create through the API with who made it', async function () {
        const res = await request(app)
          .post(`/${name}`)
          .set('x-access-token', token)
          .set('user-agent', 'audit-test')
          .send({ title: 'first', secret: 's1', views: 1, counter: 1 })
          .expect(200)
        id = res.body.id
        const rows = await rowsFor(id)
        expect(rows).to.have.lengthOf(1)
        const row = rows[0]
        expect(row).to.include({ collection: name, document_id: String(id), action: 'create' })
        expect(row.changes).to.eql([])
        expect(row.actor).to.include({ id: userId, collection: 'users' })
        expect(row.actor.email).to.match(/@example.com$/)
        expect(row.source).to.eql({ type: 'api', name: `POST /${name}` })
        expect(row.request).to.include({ method: 'POST', url: `/${name}`, user_agent: 'audit-test' })
        expect(row.meta).to.include({ owner: userId, owner_collection: 'users' })
        expect(row.at).to.equal(row.meta.created)
      })

      it('records changed fields, masks and skips, and drops the query string', async function () {
        const doc = await db.get(id)
        doc.title = 'second'
        doc.secret = 's2'
        doc.views = 2
        await request(app)
          .put(`/${name}/${id}?token=${token}`)
          .send(doc)
          .expect(200)
        const rows = await rowsFor(id)
        expect(rows).to.have.lengthOf(2)
        const row = rows[1]
        expect(row.action).to.equal('update')
        expect(byField(row.changes)).to.eql([
          { field: 'secret', masked: true },
          { field: 'title', from: 'first', to: 'second' },
        ])
        expect(row.request.url).to.equal(`/${name}/${id}`)
        expect(JSON.stringify(row)).to.not.contain(token)
        expect(JSON.stringify(row)).to.not.contain('s2')
      })

      it('records the source named by background code, with no person', async function () {
        const doc = await db.get(id)
        doc.status = 'closed'
        await api.audit.run({ source: { type: 'schedule', name: 'nightly', run_id: 'run-1' } }, () => db.update(id, doc))
        const row = (await rowsFor(id)).pop()
        expect(row.source).to.eql({ type: 'schedule', name: 'nightly', run_id: 'run-1' })
        expect(row.actor).to.equal(null)
        expect(row.request).to.equal(undefined)
        expect(row.changes).to.eql([{ field: 'status', to: 'closed' }])
      })

      it('writes no row when nothing changed', async function () {
        const before = (await rowsFor(id)).length
        const doc = await db.get(id)
        doc.meta.updated = new Date().toISOString()
        doc.views = 99
        await db.update(id, doc)
        expect(await rowsFor(id)).to.have.lengthOf(before)
      })

      it('records a single mongo-style update', async function () {
        const result = await db.updateWithQuerySingle(id, { $set: { counter: 5 } })
        expect(result.matchedCount).to.equal(1)
        const row = (await rowsFor(id)).pop()
        expect(row.changes).to.eql([{ field: 'counter', from: 1, to: 5 }])
        expect(row.meta).to.include({ owner: userId })
      })

      it('records one row per document for a bulk update', async function () {
        const tag = `bulk-${name}-${testutils.generateDocumentId()}`
        const a = await db.create({ title: 'bulk a', tag, status: 'open' })
        const b = await db.create({ title: 'bulk b', tag, status: 'open' })
        const result = await db.updateWithQuery({ tag }, { $set: { status: 'done' } })
        expect(result.matchedCount).to.equal(2)
        for (const docId of [a, b]) {
          const rows = await rowsFor(docId)
          expect(rows.map((row) => row.action)).to.eql(['create', 'update'])
          expect(rows[1].changes).to.eql([{ field: 'status', from: 'open', to: 'done' }])
        }
      })

      it('records a bulk update to a nested field', async function () {
        const tag = `nested-${name}-${testutils.generateDocumentId()}`
        const docId = await db.create({ title: 'nested', tag, profile: { city: 'A' } })
        await db.updateWithQuery({ tag }, { $set: { 'profile.city': 'B' } })
        const rows = await rowsFor(docId)
        expect(rows.map((row) => row.action)).to.eql(['create', 'update'])
        expect(rows[1].changes).to.eql([{ field: 'profile.city', from: 'A', to: 'B' }])
      })

      it('records an edit to a document read with find, then saved', async function () {
        const tag = `found-${name}-${testutils.generateDocumentId()}`
        const docId = await db.create({ title: 'found', tag, status: 'open' })
        const [doc] = await db.find({ tag })
        doc.status = 'closed'
        await db.update(docId, doc)
        const row = (await rowsFor(docId)).pop()
        expect(row.changes).to.eql([{ field: 'status', from: 'open', to: 'closed' }])
      })

      it('tells a field set to null from a field removed', async function () {
        const docId = await db.create({ title: 'nulls', status: 'open' })
        await db.updateWithQuerySingle(docId, { $set: { status: null } })
        await db.updateWithQuerySingle(docId, { $set: { status: 'open' } })
        await db.updateWithQuerySingle(docId, { $unset: { status: '' } })
        const rows = await rowsFor(docId)
        expect(rows.slice(1).map((row) => row.changes)).to.eql([
          [{ field: 'status', from: 'open', to: null }],
          [{ field: 'status', from: null, to: 'open' }],
          [{ field: 'status', from: 'open' }],
        ])
      })

      it('matches list items by id', async function () {
        const doc = await db.get(id)
        doc.items = [{ id: 'a', qty: 1 }]
        // A fresh copy each time: the memory store keeps the object it is given.
        await db.update(id, structuredClone(doc))
        doc.items = [{ id: 'a', qty: 2 }, { id: 'b', qty: 1 }]
        await db.update(id, structuredClone(doc))
        const row = (await rowsFor(id)).pop()
        expect(row.changes).to.eql([
          { field: 'items[id=a].qty', from: 1, to: 2 },
          { field: 'items[id=b]', to: { id: 'b', qty: 1 } },
        ])
      })

      it('masks a field inside a newly added object', async function () {
        const doc = await db.get(id)
        doc.profile = { card: { number: '4111', holder: 'Sam' } }
        await db.update(id, doc)
        const row = (await rowsFor(id)).pop()
        expect(row.changes).to.eql([{ field: 'profile', to: { card: { number: '[masked]', holder: 'Sam' } } }])
      })

      it('records nothing while audit_enabled is false or unset', async function () {
        const before = (await rowsFor(id)).length
        for (const value of [false, undefined]) {
          api.settings.audit_enabled = value
          try {
            await db.updateWithQuerySingle(id, { $set: { counter: value === false ? 6 : 7 } })
          } finally {
            api.settings.audit_enabled = true
          }
        }
        expect(await rowsFor(id)).to.have.lengthOf(before)
      })

      it('keeps the final document on delete, masked and skipped', async function () {
        await request(app)
          .delete(`/${name}/${id}`)
          .set('x-access-token', token)
          .expect(200)
        const row = (await rowsFor(id)).pop()
        expect(row.action).to.equal('delete')
        expect(row.deleted).to.include({ title: 'second', secret: '[masked]' })
        expect(row.deleted).to.not.have.property('views')
        expect(row.meta).to.include({ owner: userId })
      })
    })
  })

  describe('the audit_log collection', function () {
    let token
    let rowId

    before(async function () {
      token = await testutils.getUserWithPermissions(api, ['audit_log: create', 'audit_log: view', 'audit_log: edit', 'audit_log: delete'])
      await api.audit.flush()
      rowId = (await api.db.audit_log.find({}, 0, 1))[0]._id
    })

    it('can be read', async function () {
      await request(app).get('/audit_log').set('x-access-token', token).expect(200)
    })

    it('cannot be written through the API, even with every permission', async function () {
      await request(app).post('/audit_log').set('x-access-token', token).send({ collection: 'x' }).expect(403)
      await request(app).put(`/audit_log/${rowId}`).set('x-access-token', token).send({ collection: 'x' }).expect(403)
      await request(app).post(`/audit_log/${rowId}/update`).set('x-access-token', token).send({ $set: { collection: 'x' } }).expect(403)
      await request(app).delete(`/audit_log/${rowId}`).set('x-access-token', token).expect(403)
    })
  })

  describe('failed writes', function () {
    it('are reported and never fail the change', async function () {
      const db = api.db.auditmemory
      const id = await db.create({ title: 'x' })
      await api.audit.flush()
      const realAuditLog = api.db.audit_log
      const reported = []
      api.audit.setErrorHandler((err) => reported.push(err))
      api.db.audit_log = { create: async () => { throw new Error('disk full') } }
      try {
        await db.updateWithQuerySingle(id, { $set: { title: 'y' } })
        await api.audit.flush()
      } finally {
        api.db.audit_log = realAuditLog
        api.audit.setErrorHandler((err) => console.error(err))
      }
      expect((await db.get(id)).title).to.equal('y')
      expect(reported.map((err) => err.message)).to.eql(['disk full'])
    })
  })

  describe('while auditing is off', function () {
    it('gives requests no audit context', async function () {
      let seen = 'not called'
      api.get('/audit-off/context/check', (req, res) => {
        seen = api.audit.current()
        res.send({ status: 'OK' })
      })
      api.settings.audit_enabled = false
      try {
        await request(app).get('/audit-off/context/check').expect(200)
      } finally {
        api.settings.audit_enabled = true
      }
      expect(seen).to.equal(undefined)
    })
  })

  describe('writes after the response', function () {
    it('name no one, as the context may belong to an earlier request', async function () {
      const db = api.db.auditmemory
      const id = await db.create({ title: 'before' })
      let written
      const done = new Promise((resolve) => { written = resolve })
      api.post('/audit-late/write', async (req, res) => {
        res.send({ status: 'OK' })
        await new Promise((resolve) => (res.writableFinished ? resolve() : res.once('finish', resolve)))
        await db.updateWithQuerySingle(id, { $set: { title: 'after' } })
        written()
      })
      const token = await testutils.getUserWithPermissions(api, [])
      await request(app).post('/audit-late/write').set('x-access-token', token).expect(200)
      await done
      const row = (await rowsFor(id)).pop()
      expect(row.changes).to.eql([{ field: 'title', from: 'before', to: 'after' }])
      expect(row.actor).to.equal(null)
      expect(row.source).to.include({ type: 'api', after_response: true })
      expect(row).to.not.have.property('request')
    })
  })

  describe('api.audit.log', function () {
    it('writes rows by hand, as one batch', async function () {
      const rows = api.audit.log([
        { collection: 'auditmemory', document_id: 'manual-1', before: { a: 1 }, after: { a: 2 } },
        { collection: 'auditmemory', document_id: 'manual-2', before: { a: 1 }, after: { a: 1 } },
      ])
      expect(rows).to.have.lengthOf(1)
      const stored = await rowsFor('manual-1')
      expect(stored[0].changes).to.eql([{ field: 'a', from: 1, to: 2 }])
    })

    it('inserts a large batch in parts, and keeps going past a failed part', async function () {
      const realAuditLog = api.db.audit_log
      const sizes = []
      const reported = []
      api.audit.setErrorHandler((err, rows) => reported.push([err.message, rows.length]))
      api.db.audit_log = {
        create: async () => {},
        createMany: async (rows) => {
          sizes.push(rows.length)
          if (sizes.length === 2) {
            throw new Error('statement too large')
          }
        },
      }
      try {
        api.audit.log(Array.from({ length: 2500 }, (_, i) => ({ collection: 'auditmemory', document_id: `batch-${i}`, action: 'create' })))
        await api.audit.flush()
      } finally {
        api.db.audit_log = realAuditLog
        api.audit.setErrorHandler((err) => console.error(err))
      }
      expect(sizes).to.eql([1000, 1000, 500])
      expect(reported).to.eql([['statement too large', 1000]])
    })

    it('adds a note to rows in the same context', async function () {
      await api.audit.run({ source: { type: 'script', name: 'fix' } }, async () => {
        api.audit.note('agreed by email')
        api.audit.log({ collection: 'auditmemory', document_id: 'manual-3', before: { a: 1 }, after: { a: 3 } })
      })
      const row = (await rowsFor('manual-3'))[0]
      expect(row.note).to.equal('agreed by email')
      expect(row.source).to.eql({ type: 'script', name: 'fix' })
    })
  })

  describe('compare', function () {
    const rules = compileRules({ mask: ['bank.number'], skip: ['meta.updated'] })

    it('stores a list without ids whole', function () {
      expect(diff({ tags: ['a'] }, { tags: ['a', 'b'] }, rules)).to.eql([{ field: 'tags', from: ['a'], to: ['a', 'b'] }])
    })

    it('ignores key order and meta.updated', function () {
      expect(diff({ a: 1, b: { c: 2 }, meta: { updated: '1' } }, { b: { c: 2 }, a: 1, meta: { updated: '2' } }, rules)).to.eql([])
    })

    it('ignores a change only to skipped fields in a list without ids', function () {
      const listRules = compileRules({ skip: ['distances.*.spots_taken'], mask: ['cards.*.number'] })
      expect(diff({ distances: [{ km: 5, spots_taken: 10 }] }, { distances: [{ km: 5, spots_taken: 11 }] }, listRules)).to.eql([])
      expect(diff({ distances: [{ km: 5, spots_taken: 10 }] }, { distances: [{ km: 10, spots_taken: 11 }] }, listRules))
        .to.eql([{ field: 'distances', from: [{ km: 5 }], to: [{ km: 10 }] }])
      expect(diff({ cards: [{ number: '1' }] }, { cards: [{ number: '2' }] }, listRules)).to.eql([{ field: 'cards', masked: true }])
    })

    it('records a move in a list with ids', function () {
      const q = (...ids) => ids.map((id) => ({ id, t: id.toUpperCase() }))
      expect(diff({ q: q('a', 'b') }, { q: q('b', 'a') }, rules)).to.eql([{ field: 'q[order]', from: ['a', 'b'], to: ['b', 'a'] }])
      expect(diff({ q: q('a', 'b') }, { q: q('a', 'b', 'c') }, rules)).to.eql([{ field: 'q[id=c]', to: { id: 'c', t: 'C' } }])
      expect(diff({ q: q('a', 'b', 'c') }, { q: q('a', 'c') }, rules)).to.eql([{ field: 'q[id=b]', from: { id: 'b', t: 'B' } }])
    })

    it('masks a field when its parent is replaced', function () {
      expect(diff({}, { bank: { number: '123', name: 'X' } }, rules)).to.eql([{ field: 'bank', to: { number: '[masked]', name: 'X' } }])
    })
  })

  describe('the memory store', function () {
    it('counts like find, with offset and limit', async function () {
      const db = api.db.auditmemory
      const tag = `count-${testutils.generateDocumentId()}`
      await Promise.all([1, 2, 3, 4, 5].map((n) => db.create({ title: `c${n}`, tag })))
      expect(await db.count({ tag })).to.equal(5)
      expect(await db.count({ tag }, 2)).to.equal(3)
      expect(await db.count({ tag }, 1, 2)).to.equal(2)
      expect(await db.count({ tag }, 9)).to.equal(0)
    })
  })

  describe('touched paths', function () {
    it('lists the paths a mongo-style update touches', function () {
      expect(touchedPaths({ $set: { a: 1, 'b.c': 2 }, $unset: { d: '' } })).to.eql(['a', 'b.c', 'd'])
      expect(touchedPaths({ $set: { b: {}, 'b.c': 1 } })).to.eql(['b'])
    })

    it('gives up on replacement documents and positional paths', function () {
      expect(touchedPaths({ a: 1 })).to.equal(null)
      expect(touchedPaths({ $set: { 'items.$.qty': 1 } })).to.equal(null)
    })
  })

  // Security: a login collection's password must never reach the audit log,
  // even though auditing records changed field values. configure() adds
  // 'password' to the skip list for any enableLogin collection, so a password
  // change is recorded as a row (other fields intact) with no password value.
  describe('login collection password redaction', function () {
    const name = 'auditlogin'

    before(async function () {
      const adminToken = await testutils.getUserWithPermissions(api, 'collection: create')
      await request(app)
        .post('/collection')
        .set('x-access-token', adminToken)
        .send({
          _id: name,
          enableLogin: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              _id: { type: 'string' },
              email: { type: 'string' },
              password: { type: 'string' },
              fullName: { type: 'string' },
              roles: { type: 'array', items: { type: 'string' } },
            },
            required: ['email', 'password'],
          },
          storage: 'memory',
          documentsHaveOwners: true,
          audit: { enabled: true },
        })
        .expect(200)
    })

    it('records the change but not the password value', async function () {
      const db = api.db[name]
      const id = await db.create({ email: 'a@example.com', password: 'SECRET_PW_V1', fullName: 'Old' })
      await db.update(id, { _id: id, email: 'a@example.com', password: 'SECRET_PW_V2', fullName: 'New' })
      await api.audit.flush()

      const rows = await api.db.audit_log.find({ document_id: String(id) })
      const update = rows.find((r) => r.action === 'update')
      expect(update, 'an update row was recorded').to.not.be.undefined

      const fields = update.changes.map((c) => c.field)
      expect(fields).to.include('fullName')
      expect(fields).to.not.include('password')

      const blob = JSON.stringify(rows)
      expect(blob).to.not.contain('SECRET_PW_V1')
      expect(blob).to.not.contain('SECRET_PW_V2')
    })
  })
})
