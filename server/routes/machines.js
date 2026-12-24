const express = require('express');
const jwt = require('jsonwebtoken');
const { isValidUUID } = require('../services/workCenterEngine');
const { listCycleTimes, setCycleTimes } = require('../services/machineCycleTimeEngine');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }
    req.user = jwt.verify(authHeader.slice(7), JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!err.status || err.status >= 500) console.error('Machine route error:', err);
      res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
    }
  };
}

function requireRecordId(req, res, next) {
  if (!isValidUUID(String(req.params.recordId || ''))) {
    return res.status(400).json({ error: 'Invalid machine id' });
  }
  next();
}

router.use(verifyEmployeeAuth);

// GET /api/machines/:recordId/cycle-times
router.get(
  '/:recordId/cycle-times',
  requireRecordId,
  wrap(async (req, res) => {
    res.json({ cycle_times: await listCycleTimes(req.params.recordId) });
  })
);

// PUT /api/machines/:recordId/cycle-times  { rows: [{ component_record_id, cycle_time_seconds }] }
router.put(
  '/:recordId/cycle-times',
  requireRecordId,
  wrap(async (req, res) => {
    const rows = await setCycleTimes(req.params.recordId, req.body?.rows, req.user?.sub || null);
    res.json({ cycle_times: rows });
  })
);

module.exports = router;
