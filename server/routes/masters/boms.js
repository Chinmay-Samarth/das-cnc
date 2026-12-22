const express = require('express');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const { getDb } = require('../../lib/db');
const { uploadFile: storeFile } = require('../../lib/storage');
const { isBomsMasterSlug } = require('../../config/bomsMasterSlugs');
const {
  getActiveVersionForRecord,
  getLatestVersionForRecord,
  getDraftVersionForRecord,
  getDraftVersionRow,
  getActiveVersionRow,
  ensureDraftVersionLite,
  getVersionById,
  getVersionHistory,
  ensureDraftVersion,
  addEdge,
  updateEdge,
  deleteEdgeCascade,
  activateVersion,
  attachVersionEdgesOnly,
} = require('../../services/bomEngine');
const { emitBomUpdated } = require('../../socket/emitter');

const router = express.Router();
const supabase = getDb();
const BOM_FILE_LIMIT_MB = 50;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BOM_FILE_LIMIT_MB * 1024 * 1024 },
});

/** Multer errors would otherwise fall through to Express's HTML error page. */
function bomFileUpload(req, res, next) {
  upload.single('image')(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? `File is larger than ${BOM_FILE_LIMIT_MB} MB`
        : `Upload failed: ${err.message}`;
    return res.status(400).json({ error: message });
  });
}
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-env';

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }
    const token = authHeader.slice(7);
    req.user = jwt.verify(token, JWT_SECRET);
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
      console.error('BOM route error:', err);
      res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
    }
  };
}

async function getMaster(slug) {
  const { data, error } = await supabase
    .from('masters')
    .select('*')
    .eq('slug', slug)
    .eq('is_active', true)
    .single();

  if (error || !data) {
    const e = new Error(`Master '${slug}' not found`);
    e.status = 404;
    throw e;
  }
  return data;
}

async function verifyRecordBelongsToMaster(recordId, masterId) {
  const { data, error } = await supabase
    .from('master_records')
    .select('id, master_id')
    .eq('id', recordId)
    .eq('master_id', masterId)
    .maybeSingle();

  if (error) throw error;
  if (!data) {
    const e = new Error('Master record not found');
    e.status = 404;
    throw e;
  }
  return data;
}

function versionResponse(version, isActive) {
  if (!version) {
    return { version: null, tree: [], edges: [], is_active: false };
  }
  const { tree, edges, ...meta } = version;
  return {
    version: meta,
    tree: tree || [],
    edges: edges || [],
    is_active: isActive,
  };
}

router.use(verifyEmployeeAuth);

router.get('/:slug/records/:recordId/bom', wrap(async (req, res) => {
  const { slug, recordId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  const draft = await getDraftVersionForRecord(recordId);
  if (draft) {
    const active = await getActiveVersionForRecord(recordId);
    return res.json({
      ...versionResponse(draft, false),
      has_active_version: !!active,
    });
  }

  const active = await getActiveVersionForRecord(recordId);
  if (active) {
    return res.json(versionResponse(active, true));
  }

  const latest = await getLatestVersionForRecord(recordId);
  return res.json(versionResponse(latest, false));
}));

router.get('/:slug/records/:recordId/bom/history', wrap(async (req, res) => {
  const { slug, recordId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  const history = await getVersionHistory(recordId);
  return res.json({ history });
}));

router.get('/:slug/records/:recordId/bom/versions/:versionId', wrap(async (req, res) => {
  const { slug, recordId, versionId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  const version = await getVersionById(versionId, recordId);
  if (!version) {
    return res.status(404).json({ error: 'BOM version not found' });
  }

  return res.json({
    ...versionResponse(version, version.status === 'active'),
    read_only: version.status !== 'draft',
  });
}));

router.post('/:slug/records/:recordId/bom/activate', wrap(async (req, res) => {
  const { slug, recordId } = req.params;
  const { version_id: versionId } = req.body;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  const targetId = versionId || (await getDraftVersionForRecord(recordId))?.id;
  if (!targetId) {
    return res.status(404).json({ error: 'No draft BOM found to activate' });
  }

  const activated = await activateVersion(targetId, recordId);
  emitBomUpdated({ recordId, versionId: activated.id, action: 'activated' });
  return res.json({
    ...versionResponse(activated, true),
    message: 'BOM activated',
  });
}));

router.post('/:slug/records/:recordId/bom/edges', wrap(async (req, res) => {
  const { slug, recordId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  const hadActive = await getActiveVersionForRecord(recordId);
  const draft = await ensureDraftVersion(recordId, req.user?.sub);
  const updated = await addEdge(draft.id, recordId, req.body, req.user?.sub);

  emitBomUpdated({ recordId, versionId: updated.id, action: 'edge_added' });

  return res.json({
    ...versionResponse(updated, false),
    message: hadActive ? 'New draft revision created' : 'BOM line added',
  });
}));

router.patch('/:slug/records/:recordId/bom/edges/:edgeId', wrap(async (req, res) => {
  const { slug, recordId, edgeId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  let version = await getDraftVersionForRecord(recordId);
  if (!version) {
    const active = await getActiveVersionForRecord(recordId);
    if (!active) {
      return res.status(404).json({ error: 'No BOM version found' });
    }
    version = await ensureDraftVersion(recordId, req.user?.sub);
  }

  const edgeOnDraft = version.edges.find((e) => e.id === edgeId);
  if (!edgeOnDraft && version.status === 'draft') {
    const active = await getActiveVersionForRecord(recordId);
    const onActive = active?.edges?.find((e) => e.id === edgeId);
    if (onActive) {
      version = await ensureDraftVersion(recordId, req.user?.sub);
      const match = version.edges.find(
        (e) =>
          e.parent_element_id === onActive.parent_element_id &&
          e.child_element_id === onActive.child_element_id
      );
      if (match) {
        const updated = await updateEdge(version.id, recordId, match.id, req.body);
        emitBomUpdated({ recordId, versionId: updated.id, action: 'edge_updated' });
        return res.json({ ...versionResponse(updated, false), message: 'BOM line updated' });
      }
    }
  }

  const updated = await updateEdge(version.id, recordId, edgeId, req.body);
  emitBomUpdated({ recordId, versionId: updated.id, action: 'edge_updated' });
  return res.json({ ...versionResponse(updated, false), message: 'BOM line updated' });
}));

router.delete('/:slug/records/:recordId/bom/edges/:edgeId', wrap(async (req, res) => {
  const { slug, recordId, edgeId } = req.params;

  if (!isBomsMasterSlug(slug)) {
    return res.status(404).json({ error: 'BOMs are not available for this master type' });
  }

  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);

  let version = await getDraftVersionRow(recordId);
  if (version) {
    version = await attachVersionEdgesOnly(version, recordId);
  } else {
    const activeRow = await getActiveVersionRow(recordId);
    if (!activeRow) {
      return res.status(404).json({ error: 'No BOM version found' });
    }
    version = await ensureDraftVersionLite(recordId, req.user?.sub);
  }

  let targetEdgeId = edgeId;
  const edgeOnDraft = version.edges.find((e) => e.id === edgeId);
  if (!edgeOnDraft) {
    const activeRow = await getActiveVersionRow(recordId);
    if (activeRow) {
      const active = await attachVersionEdgesOnly(activeRow, recordId);
      const onActive = active.edges.find((e) => e.id === edgeId);
      if (onActive) {
        const match = version.edges.find(
          (e) =>
            e.parent_element_id === onActive.parent_element_id &&
            e.child_element_id === onActive.child_element_id
        );
        if (!match) {
          return res.status(404).json({ error: 'BOM edge not found on current draft' });
        }
        targetEdgeId = match.id;
      }
    }
  }

  const updated = await deleteEdgeCascade(version.id, recordId, targetEdgeId);
  emitBomUpdated({ recordId, versionId: updated.id, action: 'edge_deleted' });
  return res.json({ ...versionResponse(updated, false), message: 'BOM line removed' });
}));

async function assertBomRecord(slug, recordId) {
  if (!isBomsMasterSlug(slug)) {
    const e = new Error('BOMs are not available for this master type');
    e.status = 404;
    throw e;
  }
  const master = await getMaster(slug);
  await verifyRecordBelongsToMaster(recordId, master.id);
  return master;
}

router.get('/:slug/records/:recordId/bom/image', wrap(async (req, res) => {
  const { slug, recordId } = req.params;
  await assertBomRecord(slug, recordId);

  const { data, error } = await supabase
    .from('component_bom_images')
    .select('image_url, file_name, updated_at')
    .eq('master_record_id', recordId)
    .maybeSingle();
  if (error) throw error;
  return res.json({ image: data || null });
}));

router.post('/:slug/records/:recordId/bom/image', bomFileUpload, wrap(async (req, res) => {
  const { slug, recordId } = req.params;
  await assertBomRecord(slug, recordId);

  const file = req.file;
  if (!file) return res.status(400).json({ error: 'Choose an image to upload' });
  const ext = (file.originalname.split('.').pop() || 'png').toLowerCase();
  const isPdf = /pdf/i.test(file.mimetype || '') || ext === 'pdf';
  if (!isPdf && !/^image\//i.test(file.mimetype || '')) {
    return res.status(400).json({ error: 'BOM drawing must be an image or a PDF' });
  }
  if (isPdf) file.mimetype = 'application/pdf';
  const objectPath = `masters/${slug}/bom/${recordId}-${Date.now()}.${ext}`;
  let url;
  try {
    url = await storeFile('master-images', objectPath, file.buffer, { contentType: file.mimetype });
  } catch (err) {
    return res.status(500).json({ error: `Image upload failed: ${err.message}` });
  }

  const row = {
    master_record_id: recordId,
    image_url: url,
    file_name: file.originalname,
    updated_by: req.user?.sub ? String(req.user.sub) : null,
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await supabase
    .from('component_bom_images')
    .upsert(row, { onConflict: 'master_record_id' })
    .select('image_url, file_name, updated_at')
    .single();
  if (error) throw error;

  emitBomUpdated({ recordId, action: 'image_updated' });
  return res.json({ image: data, message: 'BOM drawing uploaded' });
}));

router.delete('/:slug/records/:recordId/bom/image', wrap(async (req, res) => {
  const { slug, recordId } = req.params;
  await assertBomRecord(slug, recordId);

  const { error } = await supabase
    .from('component_bom_images')
    .delete()
    .eq('master_record_id', recordId);
  if (error) throw error;

  emitBomUpdated({ recordId, action: 'image_removed' });
  return res.json({ image: null, message: 'BOM drawing removed' });
}));

module.exports = router;
