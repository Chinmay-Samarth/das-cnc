/**
 * Admin factory dashboard API
 */

const express = require('express');
const jwt = require('jsonwebtoken');
const { getFactoryDashboard } = require('../services/factoryDashboardEngine');
const { listActivityEvents } = require('../services/activityFeedEngine');
const { accessLevelFromUser } = require('../utils/accessLevel');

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
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

/** Home dashboard is open to everyone except work center managers. */
function canViewHome(user) {
  return accessLevelFromUser(user) !== 'MANAGER';
}

router.use(verifyEmployeeAuth);

router.get('/factory-dashboard', async (req, res) => {
  try {
    if (!canViewHome(req.user)) {
      return res.status(403).json({ error: 'Home is not available for work center managers' });
    }
    const date = req.query.date || undefined;
    const dashboard = await getFactoryDashboard({ date });
    res.json(dashboard);
  } catch (err) {
    console.error('Factory dashboard error:', err);
    res.status(500).json({ error: err.message || 'Unable to load factory dashboard' });
  }
});

router.get('/activity-feed', async (req, res) => {
  try {
    if (!canViewHome(req.user)) {
      return res.status(403).json({ error: 'Home is not available for work center managers' });
    }
    const items = await listActivityEvents({ limit: req.query.limit });
    res.json({ items });
  } catch (err) {
    console.error('Activity feed error:', err);
    res.status(500).json({ error: err.message || 'Unable to load activity feed' });
  }
});

module.exports = router;
