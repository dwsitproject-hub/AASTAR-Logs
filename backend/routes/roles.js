'use strict';

// Admin -> Roles: create, edit and delete roles and the pages each one opens.
const express = require('express');
const { getAppDb } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { createRole, deleteRole, listRoles, updateRole } = require('../services/roles');

const router = express.Router();

function actorOf(req) {
  return String(req.user.email || req.user.username || '').slice(0, 254);
}

// Known problems (validation, not found, conflicts) carry a statusCode; anything else
// goes to the app's error handler.
function handle(work) {
  return (req, res, next) => {
    Promise.resolve(work(req, res)).catch(error => {
      if (!error.statusCode) return next(error);
      return res.status(error.statusCode).json({ error: error.message });
    });
  };
}

router.get('/', requireAuth, requireAdmin, handle(async (req, res) => {
  res.json(await listRoles(getAppDb()));
}));

router.post('/', requireAuth, requireAdmin, handle(async (req, res) => {
  res.status(201).json(await createRole(getAppDb(), req.body, actorOf(req)));
}));

router.put('/:id', requireAuth, requireAdmin, handle(async (req, res) => {
  res.json(await updateRole(getAppDb(), Number(req.params.id), req.body, actorOf(req)));
}));

router.delete('/:id', requireAuth, requireAdmin, handle(async (req, res) => {
  await deleteRole(getAppDb(), Number(req.params.id));
  res.json({ message: 'Role deleted' });
}));

module.exports = router;
