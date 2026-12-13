const chai = require('chai')
const expect = chai.expect
const request = require('supertest')
const testutils = require('./testutils')
const { app, api } = testutils

// Regression tests for path traversal in the per-document REST routes. A
// document id such as "../settings/<env>" used to reach the file store, where
// it became path.join(collectionDir, id + '.json') and escaped the collection
// directory. Express decodes %2f to "/" within one path segment, so
// GET /sectest/..%2fsettings%2f<env> arrives as id "../settings/<env>".
// These assert the safe behaviour: the traversal must be rejected.
describe('security: document id path traversal', function () {
  const collection = 'sectest'
  // id that escapes the collection dir and targets testdata/settings/<env>.json
  const traversalId = '..%2fsettings%2f' + process.env.NODE_ENV
  let lowPrivToken

  before(async function () {
    const coll = {
      _id: collection,
      storage: 'file',
      documentsHaveOwners: false,
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          _id: { type: 'string' },
          title: { type: 'string' },
        },
      },
    }
    const adminToken = await testutils.getUserWithPermissions(api, 'collection: create')
    await request(app)
      .post('/collection')
      .set('x-access-token', adminToken)
      .send(coll)
      .expect(200)

    await request(app)
      .post('/' + collection)
      .set('x-access-token', await testutils.getUserWithPermissions(api, collection + ': create'))
      .send({ title: 'hello' })
      .expect(200)

    // A low-privilege user holding only "<collection>: view" / edit / delete.
    lowPrivToken = await testutils.getUserWithPermissions(api, [
      collection + ': view',
      collection + ': edit',
      collection + ': delete',
    ])
  })

  it('does not disclose the settings file via GET traversal', async function () {
    const res = await request(app)
      .get('/' + collection + '/' + traversalId)
      .set('x-access-token', lowPrivToken)
    // Must not return 200 with the settings document.
    expect(res.status).to.not.equal(200)
    expect(res.body).to.not.have.property('jwt_secret')
  })

  it('does not disclose the settings file via POST .../update traversal', async function () {
    const res = await request(app)
      .post('/' + collection + '/' + traversalId + '/update')
      .set('x-access-token', lowPrivToken)
      .send({ $set: { pwned: true } })
    expect(res.status).to.not.equal(200)
    // Ensure the settings file was not modified.
    const settings = await api.db.settings.get(process.env.NODE_ENV)
    expect(settings).to.not.have.property('pwned')
  })

  it('does not delete arbitrary files via DELETE traversal', async function () {
    // Target a throwaway file so a regression here cannot wipe real fixtures.
    await api.db.settings.create({ _id: 'sectest-victim', keep: true })
    const res = await request(app)
      .delete('/' + collection + '/..%2fsettings%2fsectest-victim')
      .set('x-access-token', lowPrivToken)
    expect(res.status).to.not.equal(200)
    const victim = await api.db.settings.get('sectest-victim')
    expect(victim).to.have.property('keep', true)
  })
})

// Regression tests for CWE-639: the write handlers authorize against the URL
// id (req.params.id) but persist the document under the body-/modifier-supplied
// _id. If the two diverge, a user allowed to edit only their own document can
// overwrite any other document (e.g. the Admin user) by pointing _id elsewhere.
describe('security: cross-document write via mismatched _id', function () {
  let adminToken
  let attackerId
  let attackerToken
  let victimId

  before(async function () {
    adminToken = await testutils.getUserWithPermissions(api, [
      'users: view', 'users: edit', 'users: create',
    ])

    // Victim document the attacker must not be able to overwrite.
    const victim = await request(app)
      .post('/users/register')
      .send({ email: 'idswap-victim@example.com', password: 'victimpass' })
      .expect(200)
    victimId = victim.body.id

    // Attacker: an ordinary self-registered user with only "edit own".
    const attacker = await request(app)
      .post('/users/register')
      .send({ email: 'idswap-attacker@example.com', password: 'attackerpass' })
      .expect(200)
    attackerId = attacker.body.id
    const login = await request(app)
      .post('/users/login')
      .send({ email: 'idswap-attacker@example.com', password: 'attackerpass' })
      .expect(200)
    attackerToken = login.body.token
  })

  it('rejects PUT whose body _id targets another document', async function () {
    const res = await request(app)
      .put('/users/' + attackerId)
      .set('x-access-token', attackerToken)
      .send({
        _id: victimId,
        email: 'idswap-attacker@example.com',
        password: 'attackerpass',
        meta: { owner: attackerId, owner_collection: 'users' },
      })
    expect(res.status).to.not.equal(200)

    // The victim document must be untouched (not overwritten with attacker creds).
    const victim = await request(app)
      .get('/users/' + victimId)
      .set('x-access-token', adminToken)
      .expect(200)
    expect(victim.body.email).to.equal('idswap-victim@example.com')

    const stillWorks = await request(app)
      .post('/users/login')
      .send({ email: 'idswap-victim@example.com', password: 'victimpass' })
    expect(stillWorks.status).to.equal(200)
  })

  it('rejects POST .../update whose modifier changes _id', async function () {
    const res = await request(app)
      .post('/users/' + attackerId + '/update')
      .set('x-access-token', attackerToken)
      .send({ $set: { _id: victimId, email: 'pwned@example.com' } })
    expect(res.status).to.not.equal(200)

    const victim = await request(app)
      .get('/users/' + victimId)
      .set('x-access-token', adminToken)
      .expect(200)
    expect(victim.body.email).to.equal('idswap-victim@example.com')
  })
})

// Regression tests for the collection-read authorization oracle. GET /:collection
// ran the (attacker-controlled) query and only enforced permission per returned
// document, so a query matching zero docs returned 200 [] while a query matching
// a doc returned 401. That difference let an unauthenticated client probe any
// field of any collection (e.g. settings.jwt_secret) character by character via
// $regex. A caller without read permission must get the same 401 regardless of
// whether the query matched, and must never receive data.
describe('security: collection read authorization oracle', function () {
  const q = (o) => encodeURIComponent(JSON.stringify(o))

  it('rejects an anonymous plain list of a non-viewable collection', async function () {
    const res = await request(app).get('/settings')
    expect(res.status).to.equal(401)
    expect(res.body).to.not.have.property('jwt_secret')
  })

  it('returns 401 for a non-matching $regex probe (no 200 [] oracle)', async function () {
    const res = await request(app)
      .get('/settings?query=' + q({ jwt_secret: { $regex: '^zzzzzzzzzzzzzzzz' } }))
    // Pre-fix this returned 200 [] because zero docs matched, leaking a "no".
    expect(res.status).to.equal(401)
  })

  it('returns 401 for a matching $regex probe, identical to the non-match', async function () {
    const res = await request(app)
      .get('/settings?query=' + q({ jwt_secret: { $regex: '^' } }))
    expect(res.status).to.equal(401)
  })

  it('does not leak match counts via the paged count path', async function () {
    const res = await request(app).get('/settings?page=1')
    expect(res.status).to.equal(401)
    expect(res.body).to.not.have.property('itemsTotal')
  })

  it('still rejects the querystring-operator form of the probe', async function () {
    const nomatch = await request(app).get('/users?email=' + encodeURIComponent('^nobody-xyz'))
    const match = await request(app).get('/users?email=' + encodeURIComponent('^'))
    expect(nomatch.status).to.equal(401)
    expect(match.status).to.equal(401)
  })
})

// Regression test: POST /:collection/:id/update echoes the updated document.
// A caller with "edit" but not "view" could therefore read any document by
// sending an empty modifier, so the handler must not return document contents
// to a caller who cannot view it.
describe('security: update must not leak document to edit-only caller', function () {
  const collection = 'editleak'
  let editOnlyToken

  before(async function () {
    const adminToken = await testutils.getUserWithPermissions(api, 'collection: create')
    await request(app)
      .post('/collection')
      .set('x-access-token', adminToken)
      .send({
        _id: collection,
        storage: 'file',
        documentsHaveOwners: false,
        schema: {
          type: 'object',
          additionalProperties: true,
          properties: { _id: { type: 'string' }, secret: { type: 'string' } },
        },
      })
      .expect(200)

    await request(app)
      .post('/' + collection)
      .set('x-access-token', await testutils.getUserWithPermissions(api, collection + ': create'))
      .send({ _id: 'leakdoc', secret: 'TOPSECRET' })
      .expect(200)

    editOnlyToken = await testutils.getUserWithPermissions(api, collection + ': edit')
  })

  it('does not return document contents to an edit-only caller', async function () {
    const res = await request(app)
      .post('/' + collection + '/leakdoc/update')
      .set('x-access-token', editOnlyToken)
      .send({})
      .expect(200)
    expect(res.body).to.not.have.property('secret')
    expect(JSON.stringify(res.body)).to.not.contain('TOPSECRET')
  })
})
