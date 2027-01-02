const express = require('express');
const jwt = require('jsonwebtoken');
const {
  identifyWorker,
  loadKioskLot,
  listFirstOpJobs,
  listIncomingJobs,
  recordEntry,
  voidEntry,
  getKioskBoard,
  verifyLotSignatureChain,
} = require('../services/kioskEngine');
const {
  getKioskCatalog,
  previewEntry,
  recordProductionEntry,
  lookupEmployee,
  recordManualEntries,
} = require('../services/kioskProductionEngine');
const { listProducedLots } = require('../services/producedLotsEngine');
const { getKioskSettings, updateKioskSettings } = require('../services/kioskSettingsEngine');
const { getLotNumberSeries, updateLotNumberSeries } = require('../services/componentLotEngine');
const { assertEffectiveWCManager } = require('../services/wcContingencyEngine');
const { todayDateString } = require('../services/blanketPosEngine');
const { emitProductionUpdated } = require('../socket/emitter');
const { isAdminUser, accessLevelFromUser } = require('../utils/accessLevel');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function wrap(fn) {
  return async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (!err.status || err.status >= 500) console.error('Kiosk route error:', err);
      res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
    }
  };
}

/** Office roles never run the kiosk; it's for shop-floor staff only. */
const NON_KIOSK_LEVELS = new Set(['ADMIN', 'ACCOUNTING', 'QC']);

/** Kiosk actions run on the WC manager's (or acting manager's) session. */
async function requireKioskManager(req, res, next) {
  try {
    const { wcId } = req.params;
    if (!UUID_RE.test(String(wcId || ''))) {
      return res.status(400).json({ error: 'Invalid work center id' });
    }
    if (NON_KIOSK_LEVELS.has(accessLevelFromUser(req.user))) {
      return res.status(403).json({ error: 'The lot card kiosk is only for shop-floor staff' });
    }
    await assertEffectiveWCManager(wcId, req.user?.sub, todayDateString());
    next();
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Not allowed' });
  }
}

/** Viewing My Today daily commitments: the WC manager (or acting manager), or an admin. */
async function requireWcManagerOrAdmin(req, res, next) {
  try {
    const { wcId } = req.params;
    if (!UUID_RE.test(String(wcId || ''))) {
      return res.status(400).json({ error: 'Invalid work center id' });
    }
    await assertEffectiveWCManager(wcId, req.user?.sub, todayDateString(), {
      isSupervisor: isAdminUser(req.user),
    });
    next();
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message || 'Not allowed' });
  }
}

router.use(verifyEmployeeAuth);

// GET /api/kiosk/lot-number-series
router.get(
  '/lot-number-series',
  wrap(async (req, res) => {
    res.json({ series: await getLotNumberSeries() });
  })
);

// PATCH /api/kiosk/lot-number-series  { prefix?, next_value? }
router.patch(
  '/lot-number-series',
  wrap(async (req, res) => {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can change lot card numbering' });
    }
    const series = await updateLotNumberSeries({
      prefix: req.body?.prefix,
      next_value: req.body?.next_value,
    });
    res.json({ series });
  })
);

// GET /api/kiosk/produced-lots?from=YYYY-MM-DD&to=YYYY-MM-DD&work_center_id=&operation=&search=
router.get(
  '/produced-lots',
  wrap(async (req, res) => {
    res.json(
      await listProducedLots({
        from: req.query.from || undefined,
        to: req.query.to || undefined,
        work_center_id: req.query.work_center_id || undefined,
        operation: req.query.operation || undefined,
        search: req.query.search || undefined,
      })
    );
  })
);

// GET /api/kiosk/settings
router.get(
  '/settings',
  wrap(async (req, res) => {
    res.json({ settings: await getKioskSettings() });
  })
);

// PATCH /api/kiosk/settings  { good_min_pct?, ok_min_pct?, punch_out_grace_minutes?, open_break_cap_minutes? }
router.patch(
  '/settings',
  wrap(async (req, res) => {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can change kiosk settings' });
    }
    res.json({ settings: await updateKioskSettings(req.body || {}) });
  })
);

// GET /api/kiosk/lots/:lotId/signature-check  (admin audit)
router.get(
  '/lots/:lotId/signature-check',
  wrap(async (req, res) => {
    if (!isAdminUser(req.user)) return res.status(403).json({ error: 'Admins only' });
    if (!UUID_RE.test(req.params.lotId)) return res.status(400).json({ error: 'Invalid lot id' });
    res.json(await verifyLotSignatureChain(req.params.lotId));
  })
);

// GET /api/kiosk/:wcId/board
router.get(
  '/:wcId/board',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json(await getKioskBoard(req.params.wcId));
  })
);

// POST /api/kiosk/:wcId/identify  { employee_code }
router.post(
  '/:wcId/identify',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json(await identifyWorker(req.params.wcId, req.user.sub, req.body?.employee_code));
  })
);

// GET /api/kiosk/:wcId/catalog  (machines, components with cycle times, waiting lots)
router.get(
  '/:wcId/catalog',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json(await getKioskCatalog(req.params.wcId));
  })
);

// GET /api/kiosk/:wcId/employee?code=0273  (manual entry: who the past production belongs to)
router.get(
  '/:wcId/employee',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json({ employee: await lookupEmployee(req.query.code) });
  })
);

// POST /api/kiosk/:wcId/manual-entries
//   { employee_code, component_id, machine_id, rows: [{ date: 'YYYY-MM-DD', lot_number, hours, good_qty }] }
router.post(
  '/:wcId/manual-entries',
  requireKioskManager,
  wrap(async (req, res) => {
    const result = await recordManualEntries(req.params.wcId, req.user.sub, req.body || {});
    if (result.recorded) {
      emitProductionUpdated({ action: 'kiosk_manual_entries', workCenterId: req.params.wcId });
    }
    res.json(result);
  })
);

// POST /api/kiosk/:wcId/preview  { worker_token, component_id | lot_number, machine_id? }
router.post(
  '/:wcId/preview',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json(await previewEntry(req.params.wcId, req.user.sub, req.body || {}));
  })
);

// GET /api/kiosk/:wcId/first-op-jobs
router.get(
  '/:wcId/first-op-jobs',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json({ jobs: await listFirstOpJobs(req.params.wcId) });
  })
);

// GET /api/kiosk/:wcId/jobs  (My Today: daily commitments + incoming lot operations, view only)
router.get(
  '/:wcId/jobs',
  requireWcManagerOrAdmin,
  wrap(async (req, res) => {
    const [jobs, incoming] = await Promise.all([
      listFirstOpJobs(req.params.wcId),
      listIncomingJobs(req.params.wcId),
    ]);
    res.json({ jobs, incoming });
  })
);

// GET /api/kiosk/:wcId/lots/:lotNumber
router.get(
  '/:wcId/lots/:lotNumber',
  requireKioskManager,
  wrap(async (req, res) => {
    res.json(await loadKioskLot(req.params.wcId, req.params.lotNumber));
  })
);

// POST /api/kiosk/:wcId/entries
//   { worker_token, component_id, machine_id?, good_qty }                 — new lot (first operation here)
//   { worker_token, lot_number, machine_id?, good_qty, scrap_qty? }       — existing lot (later operation)
//   { worker_token, good_qty, scrap_qty, production_card_id }             — legacy daily-commitment job
router.post(
  '/:wcId/entries',
  requireKioskManager,
  wrap(async (req, res) => {
    const body = req.body || {};
    const result = body.production_card_id
      ? await recordEntry(req.params.wcId, req.user.sub, body)
      : await recordProductionEntry(req.params.wcId, req.user.sub, body);
    emitProductionUpdated({
      action: result.new_lot ? 'kiosk_lot_started' : 'kiosk_entry',
      workCenterId: req.params.wcId,
      employeeId: result.signature?.employee_id || null,
      cardId: result.production_card_id || undefined,
    });
    res.status(201).json(result);
  })
);

// POST /api/kiosk/:wcId/entries/:signatureId/void  { reason? }
router.post(
  '/:wcId/entries/:signatureId/void',
  requireKioskManager,
  wrap(async (req, res) => {
    if (!UUID_RE.test(req.params.signatureId)) {
      return res.status(400).json({ error: 'Invalid entry id' });
    }
    const voided = await voidEntry(
      req.params.wcId,
      req.user.sub,
      req.params.signatureId,
      req.body?.reason
    );
    emitProductionUpdated({
      action: 'kiosk_entry_voided',
      workCenterId: req.params.wcId,
      employeeId: voided.employee_id,
    });
    res.json({ entry: voided });
  })
);

module.exports = router;
