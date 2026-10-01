#!/usr/bin/env node
/**
 * Company access safety net.
 *
 * Needs a throwaway Postgres database, because it drops and recreates every
 * table, and the point is to exercise the real recursive parentId query:
 *
 *   DB_HOST=localhost DB_PORT=55432 DB_NAME=company_access_test \
 *     node scripts/test-company-access.js
 *
 * Builds CORP A > SUB A1 > BRANCH A1a, plus CORP B, then checks that:
 *  1. A user assigned to A1 can access A1 and A1a, and nothing else.
 *  2. A list filter can only narrow: ?companyId=B gives that user nothing,
 *     and ?companyIds=A gives only the part of A they can already see.
 *  3. A move counts immediately: A1 moved under B leaves A's users at once.
 *  4. requireCompanyAccess 404s a company outside the user's access.
 *  5. hierarchyError rejects a BRANCH parent, a parentless SUB or BRANCH, a
 *     CORP with a parent and a cycle, and accepts a valid move.
 * Exits non-zero on the first failed assertion.
 */

'use strict';

if (!/test/i.test(process.env.DB_NAME || '')) {
  console.error('Refusing to run: DB_NAME must name a throwaway test database, because this wipes it.');
  process.exit(1);
}

const assert = require('assert');
const { Op } = require('sequelize');
const { sequelize, Company, User, UserCompany } = require('../models');
const { checkDocumentAccess, applyRequestedCompanyFilter, requireCompanyAccess } = require('../middleware/documentAccess');
const { hierarchyError } = require('../utils/companyHierarchy');

async function accessFor(user) {
  const req = { user: { userId: user.id, role: user.role } };
  await new Promise((resolve, reject) => {
    checkDocumentAccess(req, { status: () => ({ json: reject }) }, resolve);
  });
  return req.accessibleCompanyIds;
}

async function filteredIds(accessible, query) {
  const where = {};
  await applyRequestedCompanyFilter(where, accessible, query);
  return where.companyId[Op.in].slice().sort();
}

const sorted = ids => ids.slice().sort();

(async () => {
  await sequelize.sync({ force: true });

  const A = await Company.create({ name: 'A', type: 'CORP' });
  const A1 = await Company.create({ name: 'A1', type: 'SUB', parentId: A.id });
  const A1a = await Company.create({ name: 'A1a', type: 'BRANCH', parentId: A1.id });
  const B = await Company.create({ name: 'B', type: 'CORP' });

  const subUser = await User.create({ name: 'Sub user', email: 'sub@example.com', role: 'external_user' });
  const corpUser = await User.create({ name: 'Corp user', email: 'corp@example.com', role: 'external_user' });
  await UserCompany.create({ userId: subUser.id, companyId: A1.id });
  await UserCompany.create({ userId: corpUser.id, companyId: A.id });

  // 1
  const subAccess = await accessFor(subUser);
  assert.deepStrictEqual(sorted(subAccess), sorted([A1.id, A1a.id]));

  // 2
  assert.deepStrictEqual(await filteredIds(subAccess, { companyId: B.id }), []);
  assert.deepStrictEqual(await filteredIds(subAccess, { companyIds: `${A.id}, ${B.id}` }), sorted([A1.id, A1a.id]));
  assert.deepStrictEqual(await filteredIds([], { companyId: B.id }), []);
  assert.deepStrictEqual(await filteredIds(null, { companyId: A1.id }), sorted([A1.id, A1a.id]));

  // 3
  assert.deepStrictEqual(sorted(await accessFor(corpUser)), sorted([A.id, A1.id, A1a.id]));
  await A1.update({ parentId: B.id });
  assert.deepStrictEqual(await accessFor(corpUser), [A.id]);
  await A1.update({ parentId: A.id });

  // 4
  let status = null;
  let passed = false;
  requireCompanyAccess(
    { params: { id: B.id }, accessibleCompanyIds: subAccess },
    { status: code => { status = code; return { json: () => {} }; } },
    () => { passed = true; }
  );
  assert.strictEqual(status, 404);
  assert.strictEqual(passed, false);

  // 5
  assert.match(await hierarchyError(null, 'BRANCH', A1a.id), /CORP or SUB/);
  assert.match(await hierarchyError(A1.id, 'SUB', null), /must have a parent/);
  assert.match(await hierarchyError(B.id, 'CORP', A.id), /cannot have a parent/);
  assert.match(await hierarchyError(A.id, null, A1.id), /itself or one of its own descendants/);
  assert.match(await hierarchyError(A1.id, 'SUB', A1.id), /itself or one of its own descendants/);
  assert.strictEqual(await hierarchyError(A1.id, 'SUB', B.id), null);

  console.log('Company access checks passed.');
  await sequelize.close();
})().catch(async err => {
  console.error(err);
  await sequelize.close();
  process.exit(1);
});
