'use strict';
// src/lib/rbac.js — role-based access control matrix.
// Roles: admin > finance/cbo (staff) > viewer > client.
// Permission = "<entity>.<action>".

const PERMISSIONS = {
  admin:   ['*'],
  finance: [
    'invoice.read', 'invoice.create', 'invoice.edit', 'invoice.void',
    'client.read', 'client.create', 'client.edit',
    'payment.read', 'payment.import', 'payment.manual', 'payment.allocate',
    'payment.refund', 'recon.run', 'recon.review', 'recon.override',
    'deliverable.read', 'deliverable.upload', 'deliverable.edit', 'deliverable.unlock',
    'asset.link', 'report.read', 'audit.read', 'fira.read',
    'release.read', 'release.manage', 'digest.post',
  ],
  cbo: [
    'invoice.read', 'invoice.create', 'invoice.edit',
    'client.read', 'client.create', 'client.edit',
    'payment.read', 'payment.manual', 'payment.allocate',
    'recon.run', 'recon.review', 'recon.override',
    'deliverable.read', 'deliverable.upload', 'deliverable.edit', 'deliverable.unlock',
    'report.read', 'audit.read', 'fira.read',
    'release.read', 'release.manage',
  ],
  viewer: [
    'invoice.read', 'client.read', 'payment.read',
    'deliverable.read', 'report.read', 'release.read',
  ],
  client: [
    'portal.view', 'invoice.read.own', 'deliverable.read.own', 'asset.link.own',
  ],
};

/** session user can do permission p? */
function can(user, p) {
  if (!user) return false;
  const perms = PERMISSIONS[user.role] || [];
  if (perms.includes('*')) return true;
  if (perms.includes(p)) return true;
  // "own" variants are checked by route handlers with client_id scoping
  return false;
}

function canAny(user, list) { return list.some((p) => can(user, p)); }

module.exports = { can, canAny, PERMISSIONS };
