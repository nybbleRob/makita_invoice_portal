/**
 * Company Hierarchy Utilities
 * Handles recursive company hierarchy queries for document access control
 *
 * IMPORTANT: Documents are assigned to companies using account number (referenceNo)
 * during import/parsing. The invoice.companyId links to the company.
 */

const { sequelize, Company } = require('../models');
const { QueryTypes } = require('sequelize');

/**
 * The given companies plus every company below them. Walks the live parentId
 * links, so a moved company or a new branch counts from the moment it is
 * saved. UNION (not UNION ALL) ends the walk even if the data holds a cycle.
 *
 * @param {string|string[]} companyIds - UUID or UUIDs of the starting companies
 * @returns {Promise<string[]>} The starting companies that exist, plus all their descendants
 */
async function getDescendantCompanyIds(companyIds) {
  const ids = [].concat(companyIds).filter(Boolean);
  if (ids.length === 0) {
    return [];
  }

  const rows = await sequelize.query(`
    WITH RECURSIVE tree AS (
      SELECT id FROM companies WHERE id IN (:ids)
      UNION
      SELECT c.id FROM companies c JOIN tree t ON c."parentId" = t.id
    )
    SELECT id FROM tree
  `, { replacements: { ids }, type: QueryTypes.SELECT });

  return rows.map(r => r.id);
}

// The hierarchy rules the Add/Edit forms follow, checked against the record
// as it will be saved: CORP is a root, SUB and BRANCH sit under a CORP or SUB,
// and nothing may sit under itself or one of its own descendants. Returns an
// error message, or null when the hierarchy is valid.
async function hierarchyError(companyId, type, parentId) {
  if (type === 'CORP' && parentId) return 'CORP companies cannot have a parent';
  if ((type === 'SUB' || type === 'BRANCH') && !parentId) return 'SUB and BRANCH companies must have a parent';
  if (!parentId) return null;

  const parent = await Company.findByPk(parentId, { attributes: ['id', 'type'] });
  if (!parent) return 'Parent company not found';
  if (parent.type !== 'CORP' && parent.type !== 'SUB') return 'Parent must be a CORP or SUB company';
  if (companyId && (await getDescendantCompanyIds(companyId)).includes(parentId)) {
    return 'A company cannot be placed under itself or one of its own descendants';
  }
  return null;
}

module.exports = {
  getDescendantCompanyIds,
  hierarchyError
};
