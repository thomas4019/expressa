const util = require('../../util')

exports.settingSchema = {
  audit_enabled: {
    type: 'boolean',
    description: 'Whether collections with auditing switched on record their changes in audit_log. On unless set to false.',
    format: 'checkbox',
    default: true,
  }
}

exports.collections = [{
  _id: 'audit_log',
  schema: {
    type: 'object',
    properties: {
      collection: { type: 'string' },
      document_id: { type: 'string' },
      action: { type: 'string', enum: ['create', 'update', 'delete'] },
      at: { type: 'string' },
      actor: {
        type: ['object', 'null'],
        additionalProperties: true,
        properties: {
          id: { type: 'string' },
          collection: { type: 'string' },
          email: { type: 'string' },
          roles: { type: 'array', items: { type: 'string' } },
        }
      },
      source: {
        type: 'object',
        additionalProperties: true,
        properties: {
          type: { type: 'string' },
          name: { type: 'string' },
          run_id: { type: 'string' },
        }
      },
      request: { type: 'object', additionalProperties: true, properties: {} },
      changes: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {} } },
      deleted: { type: 'object', additionalProperties: true, properties: {} },
      note: { type: 'string' },
    }
  },
  admin: {
    columns: ['at', 'collection', 'document_id', 'action', 'actor.email', 'source.type', 'source.name']
  },
  storage: 'file',
  documentsHaveOwners: true,
}]

exports.init = function (api) {
  // Rows are only ever added by the audit trail itself. No role, Admin
  // included, can add, edit or remove them through the API.
  api.addCollectionListenerWithPriority(['post', 'put', 'delete'], 'audit_log', -100, function auditLogIsAppendOnly () {
    throw new util.ApiError(403, 'audit_log can only be read')
  })
}
