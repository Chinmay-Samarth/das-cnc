import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  Boxes,
  CheckCircle2,
  Clock3,
  Cog,
  Factory,
  LogOut,
  Maximize2,
  Minimize2,
  Printer,
  RotateCcw,
  Search,
} from 'lucide-react';
import api from '../api/client';
import { useSocket } from '../socket/socketContext';
import {
  EfficiencyHero,
  EmptyState,
  LotCardSheet,
  ShopCardPrintDialog,
  Skeleton,
  appConfirm,
} from '../components/mes';
import { formatDisplayDate } from '../utils/dateFormat';
import KioskNumPad from './kiosk/KioskNumPad';
import KioskWorkerCard from './kiosk/KioskWorkerCard';
import './kiosk/kiosk.css';

const IDLE_RESET_MS = 90 * 1000;
const BOARD_REFRESH_MS = 15 * 1000;
const LOT_NUMBER_RE = /^[A-Z0-9]{2}\d{3}$/;

function errorText(err, fallback) {
  return err?.response?.data?.error || err?.message || fallback;
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}


function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function formatClock(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function onlyMachineOf(rates, machineById) {
  const usable = (rates || []).filter((m) => machineById[m.machine_id]);
  return usable.length === 1 ? usable[0].machine_id : '';
}

function efficiencyOf(good, goal) {
  if (!(goal > 0)) return null;
  return Math.round((Number(good) / goal) * 1000) / 10;
}

// ---------------------------------------------------------------------------
// Sample mode (practice only — nothing reaches the server)
// ---------------------------------------------------------------------------

const SAMPLE_EMPLOYEE = { id: 'sample-worker', full_name: 'Sample Worker', employee_code: '000', job_description: 'CNC Operator' };
const SAMPLE_CATALOG = {
  machines: [
    { id: 'sample-m1', label: 'CNC-01' },
    { id: 'sample-m2', label: 'CNC-02' },
  ],
  runs_first_op: true,
  runs_later_op: true,
  runs_operation: true,
  components: [
    {
      id: 'sample-c1',
      label: 'Sample Flange 40 mm',
      number: 'B004',
      mode: 'new_lot',
      has_flow: true,
      operation_label: 'CNC Turning',
      is_machining: true,
      machines: [
        { machine_id: 'sample-m1', cycle_time_seconds: 45 },
        { machine_id: 'sample-m2', cycle_time_seconds: 60 },
      ],
    },
  ],
  lots: [
    {
      lot_id: 'sample-l1',
      lot_number: 'SA150',
      component_id: 'sample-c1',
      component_label: 'Sample Flange 40 mm',
      component_number: 'B004',
      quantity: 120,
      operation_label: 'Drilling',
      activity_type: 'machining',
      is_machining: true,
      machines: [{ machine_id: 'sample-m2', cycle_time_seconds: 30 }],
    },
  ],
};
const SAMPLE_OPERATIONS = ['CNC Turning', 'Drilling', 'Deburring', 'Final Inspection', 'Packing'];

function samplePunchIn() {
  const d = new Date();
  d.setHours(8, 0, 0, 0);
  return d;
}

function samplePreview({ componentId, lotNumber, machineId }) {
  const lot = lotNumber ? SAMPLE_CATALOG.lots.find((l) => l.lot_number === lotNumber) : null;
  const component = SAMPLE_CATALOG.components.find((c) => c.id === (lot ? lot.component_id : componentId));
  const machines = lot ? lot.machines : component?.machines || [];
  const rate = machines.find((m) => m.machine_id === machineId);
  const result = lot
    ? {
        mode: 'existing_lot',
        has_flow: true,
        lot: {
          lot: { lot_number: lot.lot_number, master_record_id: lot.component_id, quantity: lot.quantity },
          component_name: lot.component_label,
          component_number: lot.component_number,
          operation: { label: lot.operation_label, activity_type: lot.activity_type, is_inspection: false },
          remaining: lot.quantity,
          must_enter_whole_lot: true,
          can_enter: true,
          blocker: null,
          machines: lot.machines,
        },
      }
    : {
        mode: 'new_lot',
        has_flow: true,
        operation: { label: component?.operation_label, is_machining: true },
      };
  result.needs_machine = true;
  if (lotNumber && !lot) {
    result.lot = { lot: { lot_number: lotNumber }, can_enter: false, blocker: `Lot ${lotNumber} was not found`, machines: [] };
    result.needs_machine = false;
  }
  if (rate) {
    const start = samplePunchIn();
    const worked = Math.max(0, Math.floor((Date.now() - start.getTime()) / 1000));
    result.measure = {
      ok: true,
      cycle_time_seconds: rate.cycle_time_seconds,
      window_start: start.toISOString(),
      worked_seconds: worked,
      break_seconds: 0,
      goal_qty: Math.floor(worked / rate.cycle_time_seconds),
    };
  }
  return result;
}

// ---------------------------------------------------------------------------

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function SidePanel({ board, loading, worker, workerToday, focus }) {
  if (loading && !board) {
    return (
      <aside className="kiosk-side">
        <Skeleton height={112} />
        <Skeleton height={220} />
      </aside>
    );
  }
  const thresholds = board?.settings || {};
  const mine = worker && workerToday;
  const stats = mine ? workerToday : board?.wc_today;
  const hero = focus || {
    label: mine ? 'Your efficiency today' : 'Work center today',
    efficiency: stats?.efficiency_pct ?? null,
    sub: stats?.goal ? `${stats.good} / ${stats.goal} pcs vs goal` : 'No measured entries yet',
  };
  return (
    <aside className="kiosk-side" aria-label="Efficiency">
      <div className="kiosk-side-hero" aria-live="polite">
        <EfficiencyHero
          className="kiosk-efficiency"
          thresholds={thresholds}
          label={hero.label}
          efficiency={hero.efficiency}
          sub={hero.sub}
        />
      </div>
      <KioskWorkerCard worker={worker} />
    </aside>
  );
}

function StepTitle({ n, children }) {
  return (
    <h2 className="kiosk-col-title">
      <span className="kiosk-col-num" aria-hidden>
        {n}
      </span>
      {children}
    </h2>
  );
}

export default function LotCardKioskPage() {
  const { wcId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const sampleFromMyToday = searchParams.get('sample') === '1';
  const { subscribe, connected, joinWorkCenterRoom, leaveWorkCenterRoom } = useSocket();
  const now = useClock();

  const [board, setBoard] = useState(null);
  const [boardLoading, setBoardLoading] = useState(true);
  const [catalog, setCatalog] = useState(null);
  const [fatal, setFatal] = useState('');
  const [step, setStep] = useState('code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sample, setSample] = useState(false);

  const [code, setCode] = useState('');
  const [worker, setWorker] = useState(null);
  const [workerToday, setWorkerToday] = useState(null);

  const [search, setSearch] = useState('');
  const [entryMode, setEntryMode] = useState(null);
  const [componentId, setComponentId] = useState('');
  const [machineId, setMachineId] = useState('');
  const [lotNumber, setLotNumber] = useState('');
  const [qty, setQty] = useState('');
  const [scrap, setScrap] = useState('');
  const [activeQty, setActiveQty] = useState('qty');
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [result, setResult] = useState(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);

  const lastActivityRef = useRef(Date.now());
  const codeRef = useRef(null);
  const qtyRef = useRef(null);
  const scrapRef = useRef(null);
  const previewSeq = useRef(0);

  const base = `/kiosk/${wcId}`;
  const activeCatalog = sample ? SAMPLE_CATALOG : catalog;

  const loadBoard = useCallback(async () => {
    try {
      const { data } = await api.get(`${base}/board`);
      setBoard(data);
      setFatal('');
    } catch (err) {
      if (err?.response?.status === 403 || err?.response?.status === 404) {
        setFatal(errorText(err, 'You cannot open the kiosk for this work center.'));
      }
    } finally {
      setBoardLoading(false);
    }
  }, [base]);

  const loadCatalog = useCallback(async () => {
    try {
      const { data } = await api.get(`${base}/catalog`);
      setCatalog(data);
    } catch {
      setCatalog({ machines: [], components: [] });
    }
  }, [base]);

  useEffect(() => {
    loadBoard();
    loadCatalog();
    const id = setInterval(loadBoard, BOARD_REFRESH_MS);
    return () => clearInterval(id);
  }, [loadBoard, loadCatalog]);

  useEffect(() => {
    if (!connected || !wcId) return undefined;
    joinWorkCenterRoom(wcId);
    const off = subscribe('production:updated', (payload) => {
      if (!payload?.workCenterId || payload.workCenterId === wcId) {
        loadBoard();
        loadCatalog();
      }
    });
    return () => {
      off();
      leaveWorkCenterRoom(wcId);
    };
  }, [connected, wcId, subscribe, joinWorkCenterRoom, leaveWorkCenterRoom, loadBoard, loadCatalog]);

  const clearEntry = useCallback(() => {
    setSearch('');
    setEntryMode(null);
    setComponentId('');
    setMachineId('');
    setLotNumber('');
    setQty('');
    setScrap('');
    setActiveQty('qty');
    setPreview(null);
  }, []);

  const resetFlow = useCallback(() => {
    setStep('code');
    setCode('');
    setWorker(null);
    setWorkerToday(null);
    clearEntry();
    setResult(null);
    setPrintOpen(false);
    setError('');
    setSample(false);
  }, [clearEntry]);

  function startSample() {
    resetFlow();
    setSample(true);
    setWorker({ employee: SAMPLE_EMPLOYEE, worker_token: null, expiresAt: null });
    setWorkerToday({ good: 0, goal: 0, entries: 0, efficiency_pct: null });
    setStep('entry');
  }

  // Idle reset + worker token expiry.
  useEffect(() => {
    const touch = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener('pointerdown', touch);
    window.addEventListener('keydown', touch);
    const id = setInterval(() => {
      if (step === 'code' || step === 'signed' || printOpen) return;
      const idle = Date.now() - lastActivityRef.current > IDLE_RESET_MS;
      const expired = worker?.expiresAt && Date.now() > worker.expiresAt;
      if (idle || expired) resetFlow();
    }, 1000);
    return () => {
      window.removeEventListener('pointerdown', touch);
      window.removeEventListener('keydown', touch);
      clearInterval(id);
    };
  }, [step, worker, printOpen, resetFlow]);

  useEffect(() => {
    if (step === 'code') codeRef.current?.focus();
  }, [step]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && !printOpen && step !== 'code') resetFlow();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [printOpen, step, resetFlow]);

  const component = useMemo(
    () => activeCatalog?.components.find((c) => c.id === componentId) || null,
    [activeCatalog, componentId]
  );

  const machineById = useMemo(
    () => Object.fromEntries((activeCatalog?.machines || []).map((m) => [m.id, m])),
    [activeCatalog]
  );

  // First-operation work centers start new lots; later-operation ones sign lots already waiting here.
  const runsFirstOp = !!activeCatalog?.runs_first_op;
  const runsLaterOp = !!activeCatalog?.runs_later_op;
  const waitingLots = activeCatalog?.lots || [];
  const defaultMode = runsFirstOp && (!runsLaterOp || !waitingLots.length) ? 'new' : 'lot';
  const mode = entryMode || defaultMode;
  const isNewLot = mode === 'new';
  const showModeSwitch = runsFirstOp && runsLaterOp;
  // Machines belong to operation (machining) nodes; other work centers never pick one.
  const runsOperation = !!activeCatalog?.runs_operation;
  const showMachineCol = isNewLot || runsOperation;

  const listedLot = useMemo(
    () => waitingLots.find((l) => l.lot_number === lotNumber) || null,
    [waitingLots, lotNumber]
  );

  const filteredComponents = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = activeCatalog?.components || [];
    if (!q) return list;
    return list.filter((c) => [c.label, c.number, c.name].some((v) => String(v || '').toLowerCase().includes(q)));
  }, [activeCatalog, search]);

  const filteredLots = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return waitingLots.filter((l) =>
      [l.lot_number, l.component_label, l.component_number, l.operation_label].some((v) =>
        String(v || '').toLowerCase().includes(q)
      )
    );
  }, [waitingLots, search]);

  const picked = isNewLot ? componentId : lotNumber;

  // Live preview: worked time, goal and lot details for the current picks.
  useEffect(() => {
    if (step !== 'entry' || !picked) {
      setPreview(null);
      return undefined;
    }
    if (sample) {
      setPreview(
        samplePreview(isNewLot ? { componentId, machineId } : { lotNumber, machineId })
      );
      return undefined;
    }
    const seq = ++previewSeq.current;
    setPreviewLoading(true);
    const timer = setTimeout(async () => {
      try {
        const { data } = await api.post(`${base}/preview`, {
          worker_token: worker?.worker_token,
          ...(isNewLot ? { component_id: componentId } : { lot_number: lotNumber }),
          machine_id: machineId || undefined,
        });
        if (seq !== previewSeq.current) return;
        setPreview(data);
        if (data.worker_today) setWorkerToday(data.worker_today);
      } catch (err) {
        if (seq !== previewSeq.current) return;
        setPreview(null);
        setError(errorText(err, isNewLot ? 'Could not load this component' : 'Could not load this lot card'));
        if (err?.response?.status === 401) resetFlow();
      } finally {
        if (seq === previewSeq.current) setPreviewLoading(false);
      }
    }, 150);
    return () => clearTimeout(timer);
  }, [step, sample, base, worker, picked, isNewLot, componentId, machineId, lotNumber, resetFlow]);

  const lotInfo = !isNewLot ? preview?.lot || null : null;
  const lotIsMachining = lotInfo
    ? lotInfo.operation?.activity_type === 'machining'
    : !!listedLot?.is_machining;
  const needsMachine = isNewLot ? !!component?.is_machining : runsOperation && !!lotNumber && lotIsMachining;
  const isInspection = !isNewLot && !!lotInfo?.operation?.is_inspection;
  const measure = needsMachine ? preview?.measure : null;

  const pickMachines = useMemo(() => {
    const rates = isNewLot ? component?.machines : lotInfo?.machines || listedLot?.machines;
    return (rates || [])
      .filter((m) => machineById[m.machine_id])
      .map((m) => ({ ...m, label: machineById[m.machine_id].label }));
  }, [isNewLot, component, lotInfo, listedLot, machineById]);

  // A typed lot's machines only arrive with its preview.
  useEffect(() => {
    if (!isNewLot && lotInfo?.machines?.length && !machineId) {
      const only = onlyMachineOf(lotInfo.machines, machineById);
      if (only) setMachineId(only);
    }
  }, [isNewLot, lotInfo, machineId, machineById]);

  // Whole-lot operations: the lot moves on in one go, so prefill its remaining quantity.
  useEffect(() => {
    if (lotInfo?.can_enter && lotInfo.must_enter_whole_lot && !isInspection) {
      setQty(String(lotInfo.remaining));
    }
  }, [lotInfo, isInspection]);

  useEffect(() => {
    if (step !== 'entry') return;
    (activeQty === 'scrap' ? scrapRef : qtyRef).current?.focus({ preventScroll: true });
  }, [step, activeQty, picked]);

  const qtyNum = Number(qty || 0);
  const scrapNum = isInspection ? Number(scrap || 0) : 0;
  const goal = measure?.ok ? measure.goal_qty : null;
  const projected = goal != null ? efficiencyOf(qtyNum, goal) : null;

  let efficiencyFocus = null;
  if (step === 'signed' && result?.metrics) {
    efficiencyFocus = {
      label: 'This lot',
      efficiency: result.metrics.efficiency_pct,
      sub: `${result.signature?.good_qty} made · goal ${result.metrics.goal_qty} in ${formatDuration(result.metrics.worked_seconds)}`,
    };
  } else if (step === 'entry' && goal != null) {
    efficiencyFocus = {
      label: 'This entry',
      efficiency: qtyNum > 0 ? projected : null,
      sub: qtyNum > 0 ? `${qtyNum} / ${goal} pcs vs goal` : `Goal ${goal} pcs · enter what you made`,
    };
  }

  let blocker = '';
  if (isNewLot && component && !component.has_flow) blocker = 'This component has no active activity flow. Ask your manager.';
  else if (!isNewLot && lotInfo && !lotInfo.can_enter) blocker = lotInfo.blocker;
  else if (needsMachine && machineId && measure && !measure.ok) blocker = measure.blocker;

  const maxQty = !isNewLot && lotInfo ? lotInfo.remaining : null;
  const entered = qtyNum + scrapNum;
  const overMax = maxQty != null && entered > maxQty;
  const wholeLotShort = lotInfo?.must_enter_whole_lot && entered > 0 && entered !== maxQty;

  const canSign =
    !busy &&
    !previewLoading &&
    !!picked &&
    !blocker &&
    (isNewLot ? qtyNum >= 1 : !!lotInfo?.can_enter && entered > 0 && !overMax && !wholeLotShort) &&
    (!needsMachine || (!!machineId && !!measure?.ok));

  async function handleIdentify(e) {
    e?.preventDefault();
    if (!code.trim() || busy) return;
    if (sampleFromMyToday) {
      if (code.trim() !== SAMPLE_EMPLOYEE.employee_code) {
        setError(`Sample: enter punching code ${SAMPLE_EMPLOYEE.employee_code} (Sample Worker).`);
        setCode('');
        return;
      }
      startSample();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`${base}/identify`, { employee_code: code.trim() });
      setWorker({ ...data, expiresAt: Date.now() + (data.expires_in - 5) * 1000 });
      setWorkerToday(data.worker_today || null);
      clearEntry();
      setStep('entry');
      loadCatalog();
    } catch (err) {
      setError(errorText(err, 'Could not check this code'));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  const onlyMachine = (rates) => onlyMachineOf(rates, machineById);

  function switchMode(next) {
    if (next === mode) return;
    setError('');
    setEntryMode(next);
    setSearch('');
    setComponentId('');
    setLotNumber('');
    setMachineId('');
    setQty('');
    setScrap('');
    setActiveQty('qty');
  }

  function pickComponent(id) {
    setError('');
    setComponentId(id);
    setQty('');
    setScrap('');
    setActiveQty('qty');
    setMachineId(onlyMachine(activeCatalog?.components.find((c) => c.id === id)?.machines));
  }

  function pickLot(number) {
    setError('');
    setLotNumber(number);
    setQty('');
    setScrap('');
    setActiveQty('qty');
    setMachineId(onlyMachine(waitingLots.find((l) => l.lot_number === number)?.machines));
  }

  function handleSearch(value) {
    setSearch(value);
    if (isNewLot) return;
    const compact = value.toUpperCase().replace(/[\s-]/g, '');
    if (LOT_NUMBER_RE.test(compact)) {
      if (compact !== lotNumber) pickLot(compact);
    } else if (lotNumber) {
      setLotNumber('');
      setMachineId('');
      setQty('');
      setScrap('');
    }
  }

  async function handleSign(e) {
    e?.preventDefault();
    if (!canSign) return;
    setError('');
    if (sample) {
      const today = new Date().toISOString().slice(0, 10);
      const eff = efficiencyOf(qtyNum, goal);
      if (sampleFromMyToday) setSearchParams({}, { replace: true });
      setWorkerToday({ good: qtyNum, goal, entries: 1, efficiency_pct: eff });
      const rowIndex = isNewLot ? 0 : 1;
      setResult({
        new_lot: isNewLot,
        completed_operation: true,
        signature: { id: 'sample', good_qty: qtyNum, scrap_qty: 0 },
        lot: isNewLot
          ? { lot_number: 'SA200', component_label: component.label, component_number: component.number, next_operation_label: SAMPLE_OPERATIONS[1] }
          : { lot_number: listedLot.lot_number, component_label: listedLot.component_label, component_number: listedLot.component_number, next_operation_label: SAMPLE_OPERATIONS[2] },
        operation_label: SAMPLE_OPERATIONS[rowIndex],
        employee: SAMPLE_EMPLOYEE,
        machine_label: machineById[machineId]?.label,
        metrics: { ...measure, efficiency_pct: eff },
        print: {
          card_operations: SAMPLE_OPERATIONS,
          card_line: { row_index: rowIndex, date: today, operator: SAMPLE_EMPLOYEE.full_name, quantity: qtyNum },
        },
      });
      setStep('signed');
      setPrintOpen(true);
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.post(`${base}/entries`, {
        worker_token: worker.worker_token,
        ...(isNewLot ? { component_id: componentId } : { lot_number: lotNumber }),
        machine_id: needsMachine ? machineId : undefined,
        good_qty: qtyNum,
        scrap_qty: isInspection ? scrapNum : undefined,
      });
      setResult(data);
      if (data.worker_today) setWorkerToday(data.worker_today);
      setStep('signed');
      if (data.print?.card_line && !data.print.card_line.overflow) setPrintOpen(true);
      loadBoard();
      loadCatalog();
    } catch (err) {
      setError(errorText(err, 'Could not sign the lot card'));
      if (err?.response?.status === 401) resetFlow();
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    const sig = result?.signature;
    if (!sig?.id) return;
    if (sample) {
      resetFlow();
      return;
    }
    setUndoing(true);
    const ok = await appConfirm({
      title: 'Undo this entry?',
      message: `${result.employee?.full_name || 'Worker'} — ${sig.good_qty} pcs on ${result.lot?.lot_number} (${result.operation_label || 'operation'}). The quantity is taken off the lot.`,
      tone: 'warning',
      confirmLabel: 'Undo entry',
    });
    if (!ok) {
      setUndoing(false);
      return;
    }
    try {
      await api.post(`${base}/entries/${sig.id}/void`, { reason: 'Undone at kiosk' });
      resetFlow();
    } catch (err) {
      setError(errorText(err, 'Could not undo this entry'));
    } finally {
      setUndoing(false);
      loadBoard();
    }
  }

  async function handleExit() {
    const ok = await appConfirm({
      title: 'Exit the kiosk?',
      message: 'Workers will not be able to sign lot cards on this screen until you open it again.',
      tone: 'warning',
      confirmLabel: 'Exit kiosk',
    });
    if (!ok) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    navigate('/production/kiosk', { state: { exitedKiosk: true } });
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else document.documentElement.requestFullscreen?.().catch(() => {});
  }

  const printData = useMemo(() => {
    const p = result?.print;
    if (!p?.card_line || p.card_line.overflow) return null;
    return {
      operations: p.card_operations || [],
      rowIndex: p.card_line.row_index,
      date: formatDisplayDate(p.card_line.date, ''),
      operator: p.card_line.operator || result?.employee?.full_name || '',
      quantity: p.card_line.quantity ?? result?.signature?.good_qty ?? '',
    };
  }, [result]);

  const wc = board?.work_center;

  if (fatal) {
    return (
      <main className="kiosk-shell">
        <div className="kiosk-fatal">
          <EmptyState
            icon={Factory}
            title="Kiosk unavailable"
            description={fatal}
            actionLabel="Back to My Today"
            onAction={() => navigate('/production/today')}
          />
        </div>
      </main>
    );
  }

  const qtyLabel = isInspection ? 'Checked OK' : 'Produced qty';
  let qtyHelper = '';
  if (overMax) qtyHelper = `Too many — only ${maxQty} left on this lot`;
  else if (wholeLotShort) qtyHelper = `Enter the whole lot: ${maxQty} pcs${isInspection ? ' (OK + rejected)' : ''}`;
  else if (goal != null) qtyHelper = `Goal ${goal} pcs for ${formatDuration(measure.worked_seconds)} worked`;

  return (
    <main className="kiosk-shell">
      <header className="kiosk-topbar">
        <div className="kiosk-brand">
          <img src="/dascnclogo2.png" alt="DasCNC" className="kiosk-logo" />
          <div>
            <p className="kiosk-eyebrow">Lot card kiosk</p>
            <h1>{wc ? `${wc.code} — ${wc.name}` : 'Work center'}</h1>
          </div>
        </div>
        <div className="kiosk-topbar-actions">
          <span className="kiosk-clock">
            <Clock3 size={16} />
            {now.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
          </span>
          <button
            type="button"
            className="mes-btn mes-btn-secondary"
            onClick={toggleFullscreen}
            aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
          >
            {isFullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            <span className="kiosk-btn-label">{isFullscreen ? 'Exit full screen' : 'Full screen'}</span>
          </button>
          <button type="button" className="mes-btn mes-btn-secondary" onClick={handleExit} aria-label="Exit kiosk">
            <LogOut size={16} />
            <span className="kiosk-btn-label">Exit</span>
          </button>
        </div>
      </header>

      <div className="kiosk-body">
        <section className="kiosk-flow card">
          {step === 'entry' ? (
            <div className="kiosk-flow-head">
              <button type="button" className="kiosk-back-btn" onClick={resetFlow} aria-label="Sign out">
                <ArrowLeft size={20} />
              </button>
              <p className="kiosk-greeting">
                <strong>{worker?.employee?.full_name}</strong>
                {worker?.attendance?.punched_in_at ? (
                  <span> · punched in {formatClock(worker.attendance.punched_in_at)}</span>
                ) : null}
              </p>
            </div>
          ) : null}

          {sample || sampleFromMyToday ? (
            <p className="kiosk-sample-banner">
              <strong>Sample mode</strong> — practice only, nothing is saved.
              <button
                type="button"
                onClick={() => {
                  if (sampleFromMyToday) setSearchParams({}, { replace: true });
                  resetFlow();
                }}
              >
                End sample
              </button>
            </p>
          ) : null}

          {error ? (
            <p className="kiosk-error" role="alert">
              {error}
            </p>
          ) : null}

          {step === 'code' ? (
            <form className="kiosk-screen kiosk-screen-center" onSubmit={handleIdentify}>
              <h2 className="kiosk-title">Enter your punching code</h2>
              <p className="kiosk-sub">
                {sampleFromMyToday
                  ? `Sample: enter ${SAMPLE_EMPLOYEE.employee_code} (Sample Worker).`
                  : 'The same code you use on the biometric machine.'}
              </p>
              <input
                ref={codeRef}
                className="kiosk-input kiosk-input-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\s/g, '').slice(0, 12))}
                inputMode="none"
                autoComplete="off"
                aria-label="Employee code"
                placeholder="• • •"
                disabled={busy}
              />
              <KioskNumPad value={code} onChange={setCode} maxLength={12} disabled={busy} />
              <button type="submit" className="mes-btn mes-btn-primary kiosk-cta" disabled={!code.trim() || busy}>
                {busy ? 'Checking…' : 'Continue'}
              </button>
              <button type="button" className="kiosk-sample-link" onClick={startSample} disabled={busy}>
                Try a sample entry (nothing is saved)
              </button>
            </form>
          ) : null}

          {step === 'entry' ? (
            <form className={`kiosk-screen kiosk-entry${showMachineCol ? '' : ' is-two'}`} onSubmit={handleSign}>
              {/* 1 — Component (first operation here) or lot card (later operation here) */}
              <div className="kiosk-col">
                <StepTitle n={1}>{isNewLot ? 'Component' : 'Lot card'}</StepTitle>
                {showModeSwitch ? (
                  <div className="kiosk-mode" role="tablist" aria-label="What are you signing?">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={!isNewLot}
                      className={`kiosk-mode-btn${!isNewLot ? ' is-active' : ''}`}
                      onClick={() => switchMode('lot')}
                    >
                      Lot card
                      {waitingLots.length ? <span className="kiosk-mode-count">{waitingLots.length}</span> : null}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isNewLot}
                      className={`kiosk-mode-btn${isNewLot ? ' is-active' : ''}`}
                      onClick={() => switchMode('new')}
                    >
                      New lot
                    </button>
                  </div>
                ) : null}
                <label className="kiosk-search">
                  <Search size={18} />
                  <input
                    value={search}
                    onChange={(e) => handleSearch(e.target.value)}
                    placeholder={isNewLot ? 'Search name or number' : 'Lot no. (e.g. AB123) or component'}
                    aria-label={isNewLot ? 'Search components' : 'Find lot card'}
                    autoComplete="off"
                    autoCapitalize={isNewLot ? undefined : 'characters'}
                  />
                </label>
                {!activeCatalog ? (
                  <Skeleton height={200} />
                ) : isNewLot ? (
                  !activeCatalog.components.length ? (
                    <EmptyState
                      icon={Boxes}
                      title="No lots start here"
                      description="This work center does not run the first operation of any component."
                    />
                  ) : (
                    <div className="kiosk-pick-list" role="listbox" aria-label="Components">
                      {filteredComponents.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          role="option"
                          aria-selected={c.id === componentId}
                          className={`kiosk-pick${c.id === componentId ? ' is-selected' : ''}`}
                          onClick={() => pickComponent(c.id)}
                        >
                          <span className="kiosk-pick-main">
                            <strong>{c.label}</strong>
                            <span>
                              {[c.number !== c.label ? c.number : null, c.operation_label].filter(Boolean).join(' · ')}
                            </span>
                          </span>
                        </button>
                      ))}
                      {!filteredComponents.length ? <p className="kiosk-hint">No component matches “{search}”.</p> : null}
                    </div>
                  )
                ) : (
                  <div className="kiosk-lots">
                    {lotNumber ? (
                      lotInfo || listedLot ? (
                        <div className="kiosk-lot-facts" aria-live="polite">
                          <strong className="kiosk-mono">{lotNumber}</strong>
                          <span>
                            {[
                              lotInfo?.component_name || listedLot?.component_label || lotInfo?.lot?.component_label,
                              lotInfo?.operation?.label || listedLot?.operation_label,
                              (lotInfo?.remaining ?? listedLot?.quantity) != null
                                ? `${lotInfo?.remaining ?? listedLot?.quantity} pcs`
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        </div>
                      ) : previewLoading ? (
                        <Skeleton height={64} />
                      ) : null
                    ) : search.trim() ? (
                      filteredLots.length ? (
                        <div className="kiosk-pick-list is-lots" role="listbox" aria-label="Matching lot cards">
                          {filteredLots.map((l) => (
                            <button
                              key={l.lot_id}
                              type="button"
                              role="option"
                              aria-selected={false}
                              className="kiosk-pick"
                              onClick={() => {
                                setSearch(l.lot_number);
                                pickLot(l.lot_number);
                              }}
                            >
                              <span className="kiosk-pick-main">
                                <strong className="kiosk-mono">{l.lot_number}</strong>
                                <span>{[l.component_label, l.operation_label].filter(Boolean).join(' · ')}</span>
                              </span>
                              <span className="kiosk-pick-qty">{l.quantity} pcs</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <p className="kiosk-hint">
                          No lot card waiting here matches “{search.trim()}”. Type the full lot number, e.g. AB123.
                        </p>
                      )
                    ) : (
                      <p className="kiosk-hint">
                        {waitingLots.length
                          ? `${waitingLots.length} lot card${waitingLots.length === 1 ? '' : 's'} waiting here. Type the lot number or component to find it.`
                          : 'Type the lot number from the card.'}
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* 2 — Machine (operation work centers only) */}
              {showMachineCol ? (
              <div className="kiosk-col">
                <StepTitle n={2}>Machine</StepTitle>
                {!picked ? (
                  <p className="kiosk-hint">{isNewLot ? 'Pick the component first.' : 'Find the lot card first.'}</p>
                ) : (
                  <>
                    {needsMachine ? (
                      pickMachines.length ? (
                        <div className="kiosk-chip-grid" role="radiogroup" aria-label="Machine">
                          {pickMachines.map((m) => (
                            <button
                              key={m.machine_id}
                              type="button"
                              role="radio"
                              aria-checked={m.machine_id === machineId}
                              className={`kiosk-chip${m.machine_id === machineId ? ' is-selected' : ''}`}
                              onClick={() => setMachineId(m.machine_id)}
                            >
                              <strong>{m.label}</strong>
                              <span>{m.cycle_time_seconds} s / pc</span>
                            </button>
                          ))}
                        </div>
                      ) : previewLoading && !lotInfo && !isNewLot ? (
                        <Skeleton height={96} />
                      ) : (
                        <EmptyState
                          icon={Cog}
                          title="No cycle time set"
                          description="No machine here has a cycle time for this component. Ask your manager."
                        />
                      )
                    ) : !isNewLot && lotInfo?.can_enter ? (
                      <p className="kiosk-hint">No machine needed for this operation.</p>
                    ) : null}
                  </>
                )}
              </div>
              ) : null}

              {/* Quantity */}
              <div className="kiosk-col kiosk-col-qty">
                <StepTitle n={showMachineCol ? 3 : 2}>Quantity</StepTitle>

                {needsMachine || (isNewLot && !picked) ? (
                  <dl className="kiosk-summary" aria-live="polite">
                    <div>
                      <dt>Worked</dt>
                      <dd>{measure?.ok ? formatDuration(measure.worked_seconds) : '—'}</dd>
                    </div>
                    <div>
                      <dt>Cycle</dt>
                      <dd>{measure?.cycle_time_seconds ? `${measure.cycle_time_seconds}s` : '—'}</dd>
                    </div>
                    <div>
                      <dt>Goal</dt>
                      <dd>{goal ?? '—'}</dd>
                    </div>
                  </dl>
                ) : null}
                {measure?.ok && measure.window_start ? (
                  <p className="kiosk-hint">
                    From {formatClock(measure.window_start)}
                    {measure.break_seconds ? ` · lunch ${formatDuration(measure.break_seconds)} taken off` : ''}
                  </p>
                ) : null}

                {blocker ? (
                  <p className="kiosk-blocker" role="alert">
                    {blocker}
                  </p>
                ) : null}

                <div className={`kiosk-qty-fields${isInspection ? '' : ' is-single'}`}>
                  <label
                    className={`kiosk-qty-field${activeQty === 'qty' ? ' is-active' : ''}${overMax || wholeLotShort ? ' is-invalid' : ''}`}
                  >
                    <span>{qtyLabel}</span>
                    <input
                      ref={qtyRef}
                      value={qty}
                      onFocus={() => setActiveQty('qty')}
                      onChange={(e) => setQty(digitsOnly(e.target.value).slice(0, 7))}
                      inputMode="none"
                      autoComplete="off"
                      placeholder="0"
                      disabled={busy || !picked}
                    />
                  </label>
                  {isInspection ? (
                    <label
                      className={`kiosk-qty-field is-scrap${activeQty === 'scrap' ? ' is-active' : ''}${overMax || wholeLotShort ? ' is-invalid' : ''}`}
                    >
                      <span>Rejected</span>
                      <input
                        ref={scrapRef}
                        value={scrap}
                        onFocus={() => setActiveQty('scrap')}
                        onChange={(e) => setScrap(digitsOnly(e.target.value).slice(0, 7))}
                        inputMode="none"
                        autoComplete="off"
                        placeholder="0"
                        disabled={busy}
                      />
                    </label>
                  ) : null}
                </div>
                {qtyHelper ? (
                  <p className={`kiosk-qty-helper${overMax || wholeLotShort ? ' is-invalid' : ''}`}>{qtyHelper}</p>
                ) : null}
                <KioskNumPad
                  value={activeQty === 'scrap' ? scrap : qty}
                  onChange={(v) => (activeQty === 'scrap' ? setScrap(digitsOnly(v)) : setQty(digitsOnly(v)))}
                  maxLength={7}
                  disabled={busy || !picked}
                />
                <button type="submit" className="mes-btn mes-btn-primary kiosk-cta" disabled={!canSign}>
                  {busy ? 'Signing…' : isNewLot ? 'Sign & print lot card' : 'Sign lot card'}
                </button>
              </div>
            </form>
          ) : null}

          {step === 'signed' && result ? (
            <div className="kiosk-screen kiosk-screen-center kiosk-signed">
              <span className="kiosk-signed-icon">
                <CheckCircle2 size={72} strokeWidth={1.75} />
              </span>
              <h2 className="kiosk-title">{result.new_lot ? 'New lot card created' : 'Lot card signed'}</h2>
              <span className="kiosk-lot-pill is-large">{result.lot?.lot_number}</span>
              <p className="kiosk-sub">
                {[result.lot?.component_label, result.lot?.component_number].filter(Boolean).join(' · ')}
              </p>
              <dl className="kiosk-signed-facts">
                <div>
                  <dt>Signed by</dt>
                  <dd>{result.employee?.full_name || '—'}</dd>
                </div>
                <div>
                  <dt>{result.machine_label ? 'Machine' : 'Operation'}</dt>
                  <dd>{result.machine_label || result.operation_label}</dd>
                </div>
                <div>
                  <dt>Quantity</dt>
                  <dd>
                    {result.signature?.good_qty} pcs
                    {Number(result.signature?.scrap_qty) ? ` · ${result.signature.scrap_qty} rejected` : ''}
                  </dd>
                </div>
                <div>
                  <dt>{result.completed_operation ? 'Next' : 'Left here'}</dt>
                  <dd>
                    {result.completed_operation
                      ? result.lot?.next_operation_label || '—'
                      : `${result.remaining_after} pcs`}
                  </dd>
                </div>
              </dl>
              <div className="kiosk-signed-actions">
                {printData ? (
                  <button type="button" className="mes-btn mes-btn-secondary kiosk-cta" onClick={() => setPrintOpen(true)}>
                    <Printer size={18} />
                    {result.new_lot ? 'Print lot card' : 'Print this line'}
                  </button>
                ) : null}
                {!result.new_lot && !result.completed_operation ? (
                  <button
                    type="button"
                    className="mes-btn mes-btn-secondary kiosk-cta"
                    onClick={handleUndo}
                    disabled={undoing}
                  >
                    <RotateCcw size={18} />
                    Undo entry
                  </button>
                ) : null}
                <button type="button" className="mes-btn mes-btn-primary kiosk-cta" onClick={resetFlow} autoFocus>
                  Next worker
                </button>
              </div>
            </div>
          ) : null}
        </section>

        <SidePanel
          board={board}
          loading={boardLoading}
          worker={worker}
          workerToday={workerToday}
          focus={efficiencyFocus}
        />
      </div>

      {printOpen && printData ? (
        <ShopCardPrintDialog
          eyebrow={result.new_lot ? 'New lot card' : 'Next operation'}
          title={result.new_lot ? 'Print the lot card' : 'Print date, operator & qty'}
          subtitle={
            result.new_lot
              ? 'All operations from the activity flow are printed with this first line filled in.'
              : 'Feed the same lot card, same orientation. Only this operation’s line is printed.'
          }
          onConfirmPrinted={() => setPrintOpen(false)}
        >
          <LotCardSheet
            lotNumber={result.lot?.lot_number}
            componentName={result.lot?.component_number || result.lot?.component_label}
            machineNumber={result.machine_label || ''}
            operations={printData.operations}
            onlyRowIndex={result.new_lot ? null : printData.rowIndex}
            date={printData.date}
            operator={printData.operator}
            operation={result.operation_label}
            quantity={printData.quantity}
          />
        </ShopCardPrintDialog>
      ) : null}
    </main>
  );
}
