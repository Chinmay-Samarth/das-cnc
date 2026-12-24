const express = require('express')
const jwt = require('jsonwebtoken')
const multer = require('multer')
const { getDb } = require('../lib/db');
const { uploadFile } = require('../lib/storage');
const path = require('path');
const { isValidExpenseType } = require('../config/tallyLedgers');
const { isValidVoucherType } = require('../services/tallyJournalVoucher');
const { isAdminUser } = require('../utils/accessLevel');
const { peelInvoiceNoise, compactNameKey, scoreNamePair } = require('../utils/compactName');

const router = express.Router();
const supabase = getDb()

const JWT_SECRET = process.env.JWT_SECRET || "change-me-in-inv"
const upload = multer({storage: multer.memoryStorage(), limits:{fileSize : 5 * 1024 * 1024}})
const STORAGE_BUCKET = 'photos'

function verifyEmployeeAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Missing bearer token' });
    }

    const token = authHeader.slice(7);
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function cleanText(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeExpenseType(value) {
  if (value === undefined) return undefined;
  const raw = cleanText(value);
  if (raw == null) return null;
  if (!isValidExpenseType(raw)) {
    return { error: 'tally_expense_ledger_type must be labour, labour_service, consumable, raw_material, or spares_and_tools' };
  }
  return { value: raw };
}

function normalizeVoucherType(value) {
  if (value === undefined) return undefined;
  const raw = cleanText(value);
  if (raw == null || raw === 'auto') return { value: null };
  if (!isValidVoucherType(raw)) {
    return { error: 'tally_voucher_type must be purchase or journal' };
  }
  return { value: raw };
}

function parseBoolFlag(value) {
  return value === true || value === 'true' || value === '1' || value === 1;
}

function parseTdsPercent(value, { fallback = 1 } = {}) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

function toSupplier(s) {
  return {
    id: s.id,
    name: s.name,
    ledger_name: s.ledger_name || null,
    tally_expense_ledger_type: s.tally_expense_ledger_type || null,
    tally_voucher_type: s.tally_voucher_type || null,
    tally_journal_ledger: s.tally_journal_ledger || null,
    official_address: s.official_address,
    billing_address: s.billing_address,
    GSTIN: s.GSTIN,
    PAN_no: s.pan_no,
    contact_person: s.contact_person,
    contact_number: s.contact_phone ?? s.contact_number ?? null,
    email: s.email,
    customer_recommended: s.customer_recommended,
    tds: Boolean(s.tds),
    tds_percent: parseTdsPercent(s.tds_percent, { fallback: 1 }),
    bank_name: s.bank_name,
    account_number: s.account_number,
    account_type: s.account_type,
    IFSC: s.ifsc,
    payment_details: s.payment_details,
    iso_certificate_url: s.iso_certificate_url,
    lead_time_days: s.lead_time_days,
    credit_period_days: s.credit_period_days,
  };
}

/** Supplier ids picked on an Outsource step of any draft or active component flow. */
async function loadOutsourceSupplierIds(supplierIds = null) {
  let query = supabase
    .from('activity_flow_nodes')
    .select('supplier_id, flow_version_id')
    .eq('activity_type', 'outsource')
    .not('supplier_id', 'is', null);
  if (supplierIds) query = query.in('supplier_id', supplierIds);
  const { data: nodes, error } = await query;
  if (error) throw error;
  if (!nodes?.length) return new Set();

  const versionIds = [...new Set(nodes.map((n) => n.flow_version_id))];
  const { data: versions, error: vErr } = await supabase
    .from('activity_flow_versions')
    .select('id')
    .in('id', versionIds)
    .in('status', ['draft', 'active']);
  if (vErr) throw vErr;
  const liveVersions = new Set((versions || []).map((v) => v.id));
  return new Set(nodes.filter((n) => liveVersions.has(n.flow_version_id)).map((n) => n.supplier_id));
}

async function toSupplierWithOutsource(s) {
  const outsourceIds = await loadOutsourceSupplierIds([s.id]);
  return { ...toSupplier(s), is_outsource_supplier: outsourceIds.has(s.id) };
}

async function uploadCertificatePhoto(supplierId, file) {
  if (!file) {
    return null;
  }

  const extension = path.extname(file.originalname).toLowerCase() || '.jpg';
  const filePath = `${supplierId}${extension}`;

  return uploadFile(STORAGE_BUCKET, filePath, file.buffer, {
    contentType: file.mimetype,
    upsert: true,
  });
}

router.get('/',verifyEmployeeAuth, async(req,res)=>{
    try{
        const {data, error} = await supabase
        .from('suppliers')
        .select('*')
        .order('name', {ascending: true})
        
        if(error){
            throw error;
        }

        const outsourceIds = await loadOutsourceSupplierIds()
        const suppliers = (data || []).map((s) => ({
          ...toSupplier(s),
          is_outsource_supplier: outsourceIds.has(s.id),
        }))

        return res.json({ suppliers })
    }
    catch(err){
        console.error('Supplier list error ', err)
        return res.status(500).json({error: "Unable to load suppliers"})
    }
})

router.get('/lookup', verifyEmployeeAuth, async (req, res) => {
  try {
    const search = (req.query.search || '').trim();
    let query = supabase
      .from('suppliers')
      .select('id, name, GSTIN, credit_period_days')
      .order('name', { ascending: true })
      .limit(50);

    if (search) {
      const peeled = peelInvoiceNoise(search) || search;
      const compact = compactNameKey(peeled);
      const searchHasSeparators = /[^a-z0-9]/i.test(peeled);
      // Compact / substring match so "HANUMANMETALFINISHERSINVOICENO123"
      // and "electrocoats" still hit the ledger name.
      if (compact && (!searchHasSeparators || compact.length >= 6)) {
        const { data: all, error: allErr } = await supabase
          .from('suppliers')
          .select('id, name, GSTIN, credit_period_days')
          .order('name', { ascending: true })
          .limit(500);
        if (allErr) throw allErr;
        const scored = (all || [])
          .map((row) => {
            const key = compactNameKey(row.name);
            const gst = compactNameKey(row.GSTIN);
            let score = scoreNamePair(peeled, row.name);
            if (key.includes(compact) || (compact.includes(key) && key.length >= 6)) {
              score = Math.max(score, compact.length);
            }
            if (gst && gst.includes(compact)) score = Math.max(score, compact.length);
            return { row, score };
          })
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score);
        return res.json({
          results: scored.slice(0, 50).map(({ row }) => ({
            id: row.id,
            label: row.GSTIN ? `${row.name} · ${row.GSTIN}` : row.name,
            name: row.name,
            GSTIN: row.GSTIN,
            credit_period_days:
              row.credit_period_days == null || row.credit_period_days === ''
                ? null
                : Number(row.credit_period_days),
          })),
        });
      }
      query = query.or(`name.ilike.%${peeled}%,GSTIN.ilike.%${peeled}%`);
    }

    const { data, error } = await query;
    if (error) throw error;

    return res.json({
      results: (data || []).map((row) => ({
        id: row.id,
        label: row.GSTIN ? `${row.name} · ${row.GSTIN}` : row.name,
        name: row.name,
        GSTIN: row.GSTIN,
        credit_period_days:
          row.credit_period_days == null || row.credit_period_days === ''
            ? null
            : Number(row.credit_period_days),
      })),
    });
  } catch (err) {
    console.error('Supplier lookup error:', err);
    return res.status(500).json({ error: 'Unable to search suppliers' });
  }
});

router.post('/', verifyEmployeeAuth, upload.single('photo'), async(req, res)=>{
    try {
        const {
            name,
            ledger_name,
            tally_expense_ledger_type,
            official_address,
            billing_address,
            GSTIN,
            PAN_no,
            contact_person,
            contact_number,
            email,
            customer_recommended,
            tds,
            tds_percent,
            bank_name,
            account_number,
            account_type,
            IFSC,
            payment_details,
            lead_time_days,
            credit_period_days,
            tally_voucher_type,
            tally_journal_ledger,
        } = req.body

        if (!name || !GSTIN){
            return res.status(400).json({
                error: 'name and GSTIN are required'
            })
        }

        const { storeGstin, findExistingSupplier } = require('../services/girnSupplierEngine');
        const gstinNorm = storeGstin(GSTIN);

        const expense = normalizeExpenseType(tally_expense_ledger_type);
        if (expense?.error) {
          return res.status(400).json({ error: expense.error });
        }
        const voucherType = normalizeVoucherType(tally_voucher_type);
        if (voucherType?.error) {
          return res.status(400).json({ error: voucherType.error });
        }

        const existingId = gstinNorm ? await findExistingSupplier({ GSTIN: gstinNorm, name }) : null;
        const {data: existing, error:checkError} = existingId
          ? { data: { id: existingId }, error: null }
          : await supabase
        .from('suppliers')
        .select('id')
        .eq('GSTIN', gstinNorm)
        .maybeSingle();

        if(checkError && checkError.code !== 'PGRST116'){
            throw checkError
        }

        if(existing){
            return res.status(409).json({
                error: 'Supplier already exists'
            })
        }

        const { normalizeLedgerNameAgainstDb } = require('../services/tallyLedgerMatch');
        const rawLedger = cleanText(ledger_name) || cleanText(name);
        const normalizedLedger = await normalizeLedgerNameAgainstDb(rawLedger);
        const tdsEnabled = parseBoolFlag(tds);

        const insertPayload = {
            name: name,
            ledger_name: normalizedLedger,
            tally_expense_ledger_type: expense?.value ?? null,
            tally_voucher_type: voucherType?.value ?? null,
            tally_journal_ledger: cleanText(tally_journal_ledger),
            official_address: official_address,
            billing_address: billing_address || null,
            GSTIN: gstinNorm,
            pan_no: PAN_no || null,
            contact_person: contact_person || null,
            contact_phone: contact_number || null,
            email: email || null,
            customer_recommended: customer_recommended === 'true' || customer_recommended === true,
            tds: tdsEnabled,
            tds_percent: tdsEnabled ? parseTdsPercent(tds_percent, { fallback: 1 }) : parseTdsPercent(tds_percent, { fallback: 1 }),
            bank_name: bank_name || null,
            account_number: account_number || null,
            account_type: account_type || null,
            ifsc: IFSC || null,
            payment_details: payment_details || null,
            lead_time_days: lead_time_days != null && lead_time_days !== '' ? Number(lead_time_days) : null,
            credit_period_days: credit_period_days != null && credit_period_days !== '' ? Number(credit_period_days) : null,
        }

        const  {data: newSupplier, error:insertError} = await supabase
        .from('suppliers')
        .insert(insertPayload)
        .select();

        if(insertError) throw insertError

        const createdSupplier = newSupplier[0]

        if(req.file){
            const certUrl = await uploadCertificatePhoto(createdSupplier.id, req.file)
            if (certUrl){
                const {error: certificateError} = await supabase
                .from('suppliers')
                .update({iso_certificate_url: certUrl})
                .eq('id', createdSupplier.id)

                if (certificateError) throw certificateError
            }

            createdSupplier.iso_certificate_url = certUrl
        }

        return res.status(201).json({
            message: 'Supplier Created Successfully',
            supplier: toSupplier(createdSupplier),
        })
    }
    catch(err){
        console.error("Supplier Creation error", err)
        return res.status(500).json({
          error: err.message || 'Unable to create Supplier',
          details: err.details || err.hint || undefined,
        })
    }
})

router.put('/:id', verifyEmployeeAuth, upload.single('photo'), async(req, res)=>{
    try {
        const supplierId = req.params.id
        const {
            name,
            ledger_name,
            tally_expense_ledger_type,
            official_address,
            billing_address,
            GSTIN,
            PAN_no,
            contact_person,
            contact_number,
            email,
            customer_recommended,
            tds,
            tds_percent,
            bank_name,
            account_number,
            account_type,
            IFSC,
            payment_details,
            lead_time_days,
            credit_period_days,
            tally_voucher_type,
            tally_journal_ledger,
        } = req.body

        if (!name || !GSTIN){
            return res.status(400).json({
                error: 'name and GSTIN are required'
            })
        }

        const { storeGstin } = require('../services/girnSupplierEngine');
        const gstinNorm = storeGstin(GSTIN);

        const expense = normalizeExpenseType(tally_expense_ledger_type);
        if (expense?.error) {
          return res.status(400).json({ error: expense.error });
        }
        const voucherType = normalizeVoucherType(tally_voucher_type);
        if (voucherType?.error) {
          return res.status(400).json({ error: voucherType.error });
        }

        const { normalizeLedgerNameAgainstDb } = require('../services/tallyLedgerMatch');
        const rawLedger = cleanText(ledger_name) || cleanText(name);
        const normalizedLedger = await normalizeLedgerNameAgainstDb(rawLedger, {
          excludeSupplierId: supplierId,
        });
        const tdsEnabled = parseBoolFlag(tds);

        const updatePayload = {
            name: name,
            ledger_name: normalizedLedger,
            official_address: official_address || null,
            billing_address: billing_address || null,
            GSTIN: gstinNorm,
            pan_no: PAN_no || null,
            contact_person: contact_person || null,
            contact_phone: contact_number || null,
            email: email || null,
            customer_recommended: customer_recommended === 'true' || customer_recommended === true,
            tds: tdsEnabled,
            tds_percent: parseTdsPercent(tds_percent, { fallback: 1 }),
            bank_name: bank_name || null,
            account_number: account_number || null,
            account_type: account_type || null,
            ifsc: IFSC || null,
            payment_details: payment_details || null,
            credit_period_days: credit_period_days != null && credit_period_days !== '' ? Number(credit_period_days) : null,
            updated_at: new Date().toISOString(),
        }

        if (expense !== undefined) updatePayload.tally_expense_ledger_type = expense?.value ?? null
        if (voucherType !== undefined) updatePayload.tally_voucher_type = voucherType.value
        if (tally_journal_ledger !== undefined) {
            updatePayload.tally_journal_ledger = cleanText(tally_journal_ledger)
        }

        if (lead_time_days !== undefined) {
            const days = lead_time_days === null || lead_time_days === '' ? null : Number(lead_time_days)
            if (days != null && (!Number.isInteger(days) || days < 0)) {
                return res.status(400).json({ error: 'Lead days must be a whole number of 0 or more' })
            }
            updatePayload.lead_time_days = days
        }

        if(req.file){
            updatePayload.iso_certificate_url = await uploadCertificatePhoto(supplierId, req.file)
        }

        const {data: updatedSupplier, error:updateError} = await supabase
        .from('suppliers')
        .update(updatePayload)
        .eq('id', supplierId)
        .select()
        .single()

        if(updateError) throw updateError

        return res.json({
            message: 'Supplier Updated Successfully',
            supplier: await toSupplierWithOutsource(updatedSupplier),
        })
    }
    catch(err){
        console.error("Supplier update error", err)
        return res.status(500).json({
          error: err.message || 'Unable to update Supplier',
          details: err.details || err.hint || undefined,
        })
    }
})

router.patch('/:id/tds', verifyEmployeeAuth, async (req, res) => {
  try {
    const supplierId = req.params.id;
    const patch = {
      updated_at: new Date().toISOString(),
    };

    if (req.body?.tds !== undefined) {
      patch.tds = parseBoolFlag(req.body.tds);
      if (patch.tds && (req.body?.tds_percent == null || req.body?.tds_percent === '')) {
        patch.tds_percent = 1;
      }
    }
    if (req.body?.tds_percent !== undefined) {
      patch.tds_percent = parseTdsPercent(req.body.tds_percent, { fallback: 1 });
    }

    const { data: updatedSupplier, error: updateError } = await supabase
      .from('suppliers')
      .update(patch)
      .eq('id', supplierId)
      .select()
      .single();

    if (updateError) throw updateError;
    if (!updatedSupplier) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    return res.json({
      message: 'TDS updated',
      supplier: await toSupplierWithOutsource(updatedSupplier),
    });
  } catch (err) {
    console.error('Supplier TDS update error', err);
    return res.status(500).json({
      error: err.message || 'Unable to update TDS',
      details: err.details || err.hint || undefined,
    });
  }
});

router.patch('/:id/expense-type', verifyEmployeeAuth, async (req, res) => {
  try {
    const supplierId = req.params.id;
    const expense = normalizeExpenseType(req.body?.tally_expense_ledger_type ?? null);
    if (expense?.error) {
      return res.status(400).json({ error: expense.error });
    }

    const { data: updatedSupplier, error: updateError } = await supabase
      .from('suppliers')
      .update({
        tally_expense_ledger_type: expense?.value ?? null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', supplierId)
      .select()
      .maybeSingle();

    if (updateError) throw updateError;
    if (!updatedSupplier) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    return res.json({
      message: 'Product / service type updated',
      supplier: await toSupplierWithOutsource(updatedSupplier),
    });
  } catch (err) {
    console.error('Supplier expense type update error', err);
    return res.status(500).json({
      error: err.message || 'Unable to update product / service type',
      details: err.details || err.hint || undefined,
    });
  }
});

router.delete('/:id', verifyEmployeeAuth, async (req, res) => {
  try {
    if (!isAdminUser(req.user)) {
      return res.status(403).json({ error: 'Only admins can delete suppliers' });
    }

    const supplierId = req.params.id;
    const { data: existing, error: findErr } = await supabase
      .from('suppliers')
      .select('id, name')
      .eq('id', supplierId)
      .maybeSingle();

    if (findErr) throw findErr;
    if (!existing) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    const { error: delErr } = await supabase
      .from('suppliers')
      .delete()
      .eq('id', supplierId);

    if (delErr) {
      if (String(delErr.code) === '23503') {
        return res.status(409).json({
          error: `${existing.name || 'This supplier'} is linked to other records and cannot be deleted.`,
        });
      }
      throw delErr;
    }

    return res.json({ message: 'Supplier deleted successfully', id: supplierId });
  } catch (err) {
    console.error('Supplier delete error', err);
    return res.status(500).json({
      error: err.message || 'Unable to delete supplier',
      details: err.details || err.hint || undefined,
    });
  }
});

module.exports = router
