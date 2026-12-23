import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  Clock3,
  Factory,
  LogOut,
  Maximize2,
  Minimize2,
  Printer,
  RotateCcw,
  Search,
  Sparkles,
} from 'lucide-react';
import api from '../api/client';
import { useSocket } from '../socket/socketContext';
import {
  EfficiencyHero,
  EmptyState,
  LotCardSheet,
  ProgressRing,
  ShopCardPrintDialog,
  Skeleton,
  appConfirm,
} from '../components/mes';
import { formatDisplayDate } from '../utils/dateFormat';
import KioskNumPad from './kiosk/KioskNumPad';
import KioskStepper from './kiosk/KioskStepper';
import KioskWorkerCard from './kiosk/KioskWorkerCard';
import KioskLotSummary from './kiosk/KioskLotSummary';
import KioskJobTile from './kiosk/KioskJobTile';
import './kiosk/kiosk.css';

const IDLE_RESET_MS = 30 * 1000;
const BOARD_REFRESH_MS = 15 * 1000;
const STEP_INDEX = { code: 0, lot: 1, qty: 2, signed: 3 };

function errorText(err, fallback) {
  return err?.response?.data?.error || err?.message || fallback;
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

const LOT_NUMBER_LENGTH = 5;
const LOT_NUMBER_RE = /^[A-Z0-9]{2}\d{3}$/;

/** Uppercase; first 2 characters letters/digits, the last 3 digits only. */
function cleanLotNumber(value) {
  const raw = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const head = raw.slice(0, 2);
  const tail = raw.slice(2).replace(/\D/g, '').slice(0, 3);
  return head + tail;
}

function hoursAgo(h) {
  return new Date(Date.now() - h * 3600 * 1000).toISOString();
}

const SAMPLE_LOT_NUMBER = 'SA123';
const SAMPLE_NEW_LOT_NUMBER = 'SA200';
const SAMPLE_COMPONENT = 'Sample Flange 40 mm';
const SAMPLE_OPERATIONS = ['CNC Turning', 'Drilling', 'Deburring', 'Final Inspection', 'Packing'];
const SAMPLE_EMPLOYEE = {
  id: 'sample-worker',
  full_name: 'Sample Worker',
  employee_code: '000',
  job_description: 'CNC Operator',
};
const SAMPLE_JOB = {
  production_card_id: 'sample-job',
  card_number: 'JOB-SAMPLE-01',
  component_label: SAMPLE_COMPONENT,
  operation_label: SAMPLE_OPERATIONS[0],
  good: 120,
  goal: 300,
  remaining: 180,
  is_inspection: false,
  operator: SAMPLE_EMPLOYEE,
  entries: [
    { id: 'sample-e2', employee_name: 'Ravi K', good_qty: 70, scrap_qty: 2, signed_at: hoursAgo(1) },
    { id: 'sample-e1', employee_name: 'Sample Worker', good_qty: 50, scrap_qty: 0, signed_at: hoursAgo(3) },
  ],
};
const SAMPLE_LOT_INFO = {
  can_enter: true,
  lot: { lot_number: SAMPLE_LOT_NUMBER, card_number: 'JOB-SAMPLE', component_label: SAMPLE_COMPONENT },
  operation: { label: SAMPLE_OPERATIONS[1], is_inspection: false },
  target: 50,
  done_good: 10,
  done_scrap: 0,
  remaining: 40,
  must_enter_whole_lot: false,
  previous_op: { label: SAMPLE_OPERATIONS[0], good_qty: 50 },
  timeline: SAMPLE_OPERATIONS.map((label, i) => ({
    node_id: `sample-${i}`,
    label,
    done: i === 0,
    current: i === 1,
    entries: i === 0 ? [{ employee_name: SAMPLE_EMPLOYEE.full_name, good_qty: 50, scrap_qty: 0 }] : [],
  })),
};

/** Builds the same response shape as POST /entries, without touching the server. */
function sampleEntryResult({ job, lotInfo, good, scrap }) {
  const today = new Date().toISOString().slice(0, 10);
  const signature = { id: 'sample-signature', good_qty: good, scrap_qty: scrap };
  if (job) {
    const goodSoFar = job.good + good;
    if (goodSoFar < job.goal) {
      return {
        new_lot: false,
        job_progress: true,
        lot: null,
        component_label: job.component_label,
        employee: SAMPLE_EMPLOYEE,
        operation_label: job.operation_label,
        signature,
        completed_operation: false,
        goal: job.goal,
        good_so_far: goodSoFar,
        remaining_after: job.goal - goodSoFar,
        print: null,
      };
    }
    return {
      new_lot: true,
      lot: { lot_number: SAMPLE_NEW_LOT_NUMBER, component_label: job.component_label, next_operation_label: SAMPLE_OPERATIONS[1] },
      employee: SAMPLE_EMPLOYEE,
      operation_label: job.operation_label,
      signature,
      completed_operation: true,
      goal: job.goal,
      good_so_far: goodSoFar,
      remaining_after: 0,
      print: {
        card_operations: SAMPLE_OPERATIONS,
        card_line: { row_index: 0, date: today, operator: SAMPLE_EMPLOYEE.full_name, quantity: goodSoFar },
      },
    };
  }
  const remainingAfter = Math.max(0, lotInfo.remaining - good - scrap);
  const completed = remainingAfter === 0;
  return {
    new_lot: false,
    lot: { ...lotInfo.lot, next_operation_label: SAMPLE_OPERATIONS[2] },
    employee: SAMPLE_EMPLOYEE,
    operation_label: lotInfo.operation.label,
    signature,
    completed_operation: completed,
    remaining_after: remainingAfter,
    print: completed
      ? {
          card_operations: SAMPLE_OPERATIONS,
          card_line: { row_index: 1, date: today, operator: SAMPLE_EMPLOYEE.full_name, quantity: good },
        }
      : { card_operations: SAMPLE_OPERATIONS, card_line: null },
  };
}

function useClock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function SidePanel({ board, loading, worker }) {
  if (loading && !board) {
    return (
      <aside className="kiosk-side">
        <Skeleton height={112} />
        <Skeleton height={140} />
        <Skeleton height={220} />
      </aside>
    );
  }
  if (!board) return <aside className="kiosk-side" />;
  const good = board.today_good_qty;
  const goal = board.today_goal_qty;
  return (
    <aside className="kiosk-side" aria-label="Today at this work center">
      <EfficiencyHero
        className="kiosk-efficiency"
        efficiency={board.efficiency_index_pct}
        good={good}
        goal={goal}
        opsCompletedToday={board.ops_completed_today}
        hasActive={board.has_active}
      />

      <section className="kiosk-panel kiosk-goal">
        <ProgressRing
          value={good}
          max={goal || 1}
          size={88}
          stroke={8}
          label={goal ? `${Math.round((good / goal) * 100)}%` : '—'}
        />
        <div>
          <p className="kiosk-panel-eyebrow">Today&apos;s output</p>
          <p className="kiosk-goal-value">
            {good}
            <span> / {goal || '—'} good</span>
          </p>
          <p className="kiosk-hint">
            {board.ops_completed_today} operation{board.ops_completed_today === 1 ? '' : 's'} completed
          </p>
        </div>
      </section>

      <KioskWorkerCard worker={worker} />
    </aside>
  );
}

export default function LotCardKioskPage() {
  const { wcId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const endingCardId = searchParams.get('card');
  const endingLot = cleanLotNumber(searchParams.get('lot') || '');
  const sampleFromMyToday = searchParams.get('sample') === '1';
  const { subscribe, connected, joinWorkCenterRoom, leaveWorkCenterRoom } = useSocket();
  const now = useClock();

  const [board, setBoard] = useState(null);
  const [boardLoading, setBoardLoading] = useState(true);
  const [fatal, setFatal] = useState('');
  const [step, setStep] = useState('code');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [code, setCode] = useState('');
  const [worker, setWorker] = useState(null);
  const [lotInput, setLotInput] = useState('');
  const [jobs, setJobs] = useState([]);
  const [lotInfo, setLotInfo] = useState(null);
  const [job, setJob] = useState(null);
  const [good, setGood] = useState('');
  const [scrap, setScrap] = useState('');
  const [activeQty, setActiveQty] = useState('good');
  const [result, setResult] = useState(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(() => !!document.fullscreenElement);
  const [sample, setSample] = useState(false);

  const lastActivityRef = useRef(Date.now());
  const codeRef = useRef(null);
  const lotRef = useRef(null);
  const goodRef = useRef(null);
  const scrapRef = useRef(null);

  const base = `/kiosk/${wcId}`;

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

  const loadJobs = useCallback(async () => {
    try {
      const { data } = await api.get(`${base}/first-op-jobs`);
      const list = data.jobs || [];
      setJobs(list);
      return list;
    } catch {
      setJobs([]);
      return [];
    }
  }, [base]);

  useEffect(() => {
    loadBoard();
    loadJobs();
    const id = setInterval(loadBoard, BOARD_REFRESH_MS);
    return () => clearInterval(id);
  }, [loadBoard, loadJobs]);

  useEffect(() => {
    if (!connected || !wcId) return undefined;
    joinWorkCenterRoom(wcId);
    const off = subscribe('production:updated', (payload) => {
      if (!payload?.workCenterId || payload.workCenterId === wcId) {
        loadBoard();
        loadJobs();
      }
    });
    return () => {
      off();
      leaveWorkCenterRoom(wcId);
    };
  }, [connected, wcId, subscribe, joinWorkCenterRoom, leaveWorkCenterRoom, loadBoard, loadJobs]);

  const endingJob = endingCardId ? jobs.find((j) => j.production_card_id === endingCardId) || null : null;

  const resetFlow = useCallback(() => {
    setStep('code');
    setCode('');
    setWorker(null);
    setLotInput('');
    setLotInfo(null);
    setJob(null);
    setGood('');
    setScrap('');
    setActiveQty('good');
    setResult(null);
    setPrintOpen(false);
    setError('');
    setSample(false);
  }, []);

  function startSample() {
    resetFlow();
    setSample(true);
    setWorker({ employee: SAMPLE_EMPLOYEE, worker_token: null, expiresAt: null });
    setStep('lot');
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

  // Keep the caret where the worker is typing (keyboards and scanners).
  useEffect(() => {
    const target =
      step === 'code' ? codeRef : step === 'lot' ? lotRef : step === 'qty' ? (activeQty === 'good' ? goodRef : scrapRef) : null;
    target?.current?.focus();
  }, [step, activeQty]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const goBack = useCallback(() => {
    setError('');
    if (step === 'lot') resetFlow();
    else if (step === 'qty') {
      setStep('lot');
      setLotInfo(null);
      setJob(null);
      setGood('');
      setScrap('');
    } else if (step === 'signed') resetFlow();
  }, [step, resetFlow]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && !printOpen) goBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [goBack, printOpen]);

  async function handleIdentify(e) {
    e?.preventDefault();
    if (!code.trim() || busy) return;
    if (sampleFromMyToday) {
      if (code.trim() !== SAMPLE_EMPLOYEE.employee_code) {
        setError(`Sample: enter code ${SAMPLE_EMPLOYEE.employee_code} (Sample Worker started this job in My Today).`);
        setCode('');
        return;
      }
      startSample();
      chooseJob(SAMPLE_JOB);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post(`${base}/identify`, { employee_code: code.trim() });
      setWorker({ ...data, expiresAt: Date.now() + (data.expires_in - 5) * 1000 });
      setStep('lot');
      const list = await loadJobs();
      const ending = endingCardId ? list.find((j) => j.production_card_id === endingCardId) : null;
      if (ending) pickJob(ending, data.employee?.id);
      else if (endingLot) {
        setLotInput(endingLot);
        await lookupLot(endingLot, data.employee?.id);
      }
    } catch (err) {
      setError(errorText(err, 'Could not check this code'));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  async function handleLotLookup(e) {
    e?.preventDefault();
    const raw = lotInput.trim();
    if (!raw || busy) return;
    setBusy(true);
    try {
      await lookupLot(raw, worker?.employee?.id);
    } finally {
      setBusy(false);
    }
  }

  async function lookupLot(raw, employeeId) {
    setError('');
    if (sample) {
      if (cleanLotNumber(raw) !== SAMPLE_LOT_NUMBER) {
        setError(`Sample mode: try lot ${SAMPLE_LOT_NUMBER}, or tap the sample job to start a new lot.`);
        return;
      }
      setLotInfo(SAMPLE_LOT_INFO);
      setJob(null);
      setGood('');
      setScrap('');
      setActiveQty('good');
      setStep('qty');
      return;
    }
    try {
      const { data } = await api.get(`${base}/lots/${encodeURIComponent(raw)}`);
      if (!data.can_enter) {
        setError(data.blocker || 'This lot cannot be entered here.');
        return;
      }
      if (data.requires_start && !data.operator) {
        setError(
          `${data.operation?.label || 'This operation'} on lot ${data.lot.lot_number} has not been started. The manager starts it in My Today with your code.`
        );
        return;
      }
      if (data.requires_start && data.operator.id !== employeeId) {
        setError(
          `This job was started by ${data.operator.full_name} (${data.operator.employee_code}). Only they can end it.`
        );
        return;
      }
      setLotInfo(data);
      setJob(null);
      setGood(data.must_enter_whole_lot ? String(data.remaining) : '');
      setScrap('');
      setActiveQty('good');
      setStep('qty');
    } catch (err) {
      setError(errorText(err, 'Could not find this lot card'));
    }
  }

  function jobBlocker(selected, employeeId) {
    if (!selected.operator) return 'This job has not been started. The manager starts it in My Today with your code.';
    if (selected.operator.id !== employeeId) {
      return `This job was started by ${selected.operator.full_name} (${selected.operator.employee_code}). Only they can end it.`;
    }
    return '';
  }

  function pickJob(selected, employeeId = worker?.employee?.id) {
    const blocker = jobBlocker(selected, employeeId);
    if (blocker) {
      setError(blocker);
      return;
    }
    chooseJob(selected);
  }

  function chooseJob(selected) {
    setJob(selected);
    setLotInfo(null);
    setGood('');
    setScrap('');
    setActiveQty('good');
    setError('');
    setStep('qty');
  }

  const goodNum = Number(good || 0);
  const scrapNum = Number(scrap || 0);
  const entered = goodNum + scrapNum;
  const maxQty = lotInfo ? lotInfo.remaining : null;
  const overMax = maxQty != null && entered > maxQty;
  const wholeLotShort = lotInfo?.must_enter_whole_lot && entered > 0 && entered !== maxQty;
  const canSign = !busy && entered > 0 && !overMax && !wholeLotShort;
  const jobMeetsGoal = !!job && goodNum >= job.remaining;
  const isInspection = job ? job.is_inspection : lotInfo?.operation?.is_inspection;

  async function handleSign(e) {
    e?.preventDefault();
    if (!canSign) return;
    setError('');
    if (sample) {
      const data = sampleEntryResult({ job, lotInfo, good: goodNum, scrap: scrapNum });
      if (sampleFromMyToday) setSearchParams({}, { replace: true });
      setResult(data);
      setStep('signed');
      return;
    }
    setBusy(true);
    try {
      const payload = {
        worker_token: worker.worker_token,
        good_qty: goodNum,
        scrap_qty: scrapNum,
        ...(job ? { production_card_id: job.production_card_id } : { lot_number: lotInfo.lot.lot_number }),
      };
      const { data } = await api.post(`${base}/entries`, payload);
      if ((job && endingCardId) || (lotInfo && endingLot === lotInfo.lot.lot_number)) {
        setSearchParams({}, { replace: true });
      }
      loadJobs();
      setResult(data);
      setStep('signed');
      loadBoard();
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
      message: `${result.employee?.full_name || 'Worker'} — ${sig.good_qty} good${
        Number(sig.scrap_qty) ? `, ${sig.scrap_qty} rejected` : ''
      } on ${result.lot?.lot_number} (${result.operation_label || 'operation'}). The quantity is taken off the lot.`,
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
    if (!p?.card_line) return null;
    if (p.card_line.overflow) return { overflow: true };
    return {
      operations: p.card_operations || [],
      rowIndex: p.card_line.row_index,
      date: formatDisplayDate(p.card_line.date, ''),
      operator: p.card_line.operator || result?.employee?.full_name || '',
      quantity: p.card_line.quantity ?? result?.signature?.good_qty ?? '',
    };
  }, [result]);

  const wc = board?.work_center;
  const shownJobs = sample ? [SAMPLE_JOB] : jobs;
  const qtyHelper = lotInfo
    ? lotInfo.must_enter_whole_lot
      ? `Enter the whole lot: good + rejected must equal ${maxQty}`
      : `Up to ${maxQty} piece${maxQty === 1 ? '' : 's'} (good + rejected)`
    : job
      ? jobMeetsGoal
        ? "This meets today's goal — the lot card is made when you sign"
        : `${job.remaining} more good piece${job.remaining === 1 ? '' : 's'} to today's goal — then the lot card is made`
      : '';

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
          <div className="kiosk-flow-head">
            {step !== 'code' && step !== 'signed' ? (
              <button type="button" className="kiosk-back-btn" onClick={goBack} aria-label="Back">
                <ArrowLeft size={20} />
              </button>
            ) : null}
            <KioskStepper current={STEP_INDEX[step]} />
          </div>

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
              {sampleFromMyToday ? (
                <p className="kiosk-ending">
                  Ending job <strong>{SAMPLE_JOB.card_number}</strong> · {SAMPLE_JOB.operation_label} — Sample Worker,
                  enter code {SAMPLE_EMPLOYEE.employee_code}
                </p>
              ) : endingJob ? (
                <p className="kiosk-ending">
                  Ending job <strong>{endingJob.component_label}</strong> · {endingJob.operation_label}
                  {endingJob.operator ? ` — ${endingJob.operator.full_name}, enter your code` : ''}
                </p>
              ) : endingLot ? (
                <p className="kiosk-ending">
                  Ending job on lot <strong>{endingLot}</strong> — enter your code
                </p>
              ) : null}
              <h2 className="kiosk-title">Enter your punching code</h2>
              <p className="kiosk-sub">The same code you use on the biometric machine.</p>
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

          {step === 'lot' ? (
            <div className="kiosk-screen kiosk-screen-lot">
              <form className="kiosk-lot-entry" onSubmit={handleLotLookup}>
                <h2 className="kiosk-title">Lot card number</h2>
                <p className="kiosk-sub">
                  {sample
                    ? `Sample: type ${SAMPLE_LOT_NUMBER} for an existing lot`
                    : '2 letters or digits, then 3 digits — e.g. AB123'}
                </p>
                <input
                  ref={lotRef}
                  className="kiosk-input"
                  value={lotInput}
                  onChange={(e) => setLotInput(cleanLotNumber(e.target.value))}
                  inputMode="none"
                  autoComplete="off"
                  autoCapitalize="characters"
                  aria-label="Lot card number"
                  placeholder="AB123"
                  maxLength={LOT_NUMBER_LENGTH}
                  disabled={busy}
                />
                <KioskNumPad
                  value={lotInput}
                  onChange={(v) => setLotInput(cleanLotNumber(v))}
                  maxLength={LOT_NUMBER_LENGTH}
                  letterSlots={2}
                  disabled={busy}
                />
                <button
                  type="submit"
                  className="mes-btn mes-btn-primary kiosk-cta"
                  disabled={!LOT_NUMBER_RE.test(lotInput) || busy}
                >
                  <Search size={18} />
                  {busy ? 'Finding…' : 'Find lot card'}
                </button>
              </form>

              <div className="kiosk-new-lots">
                <p className="kiosk-panel-eyebrow">
                  <Sparkles size={14} /> Today&apos;s job cards
                </p>
                {shownJobs.length ? (
                  <div className="kiosk-job-grid">
                    {shownJobs.map((j) => (
                      <KioskJobTile key={j.production_card_id} job={j} onPick={pickJob} />
                    ))}
                  </div>
                ) : (
                  <p className="kiosk-hint">
                    No unfinished daily job card is due at this work center. Enter an existing lot card number.
                  </p>
                )}
              </div>
            </div>
          ) : null}

          {step === 'qty' ? (
            <form className="kiosk-screen kiosk-screen-qty" onSubmit={handleSign}>
              <KioskLotSummary info={lotInfo} job={job} />
              <div className="kiosk-qty-panel">
                <div className="kiosk-qty-fields">
                  <label
                    className={`kiosk-qty-field is-good${activeQty === 'good' ? ' is-active' : ''}${
                      overMax || wholeLotShort ? ' is-invalid' : ''
                    }`}
                  >
                    <span>{isInspection ? 'Checked OK' : 'Good'}</span>
                    <input
                      ref={goodRef}
                      value={good}
                      onFocus={() => setActiveQty('good')}
                      onChange={(e) => setGood(digitsOnly(e.target.value).slice(0, 7))}
                      inputMode="none"
                      autoComplete="off"
                      placeholder="0"
                      disabled={busy}
                    />
                  </label>
                  <label
                    className={`kiosk-qty-field is-scrap${activeQty === 'scrap' ? ' is-active' : ''}${
                      overMax || wholeLotShort ? ' is-invalid' : ''
                    }`}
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
                </div>
                <p className={`kiosk-qty-helper${overMax || wholeLotShort ? ' is-invalid' : ''}`}>
                  {overMax ? `Too many — only ${maxQty} left on this operation` : qtyHelper}
                </p>
                <KioskNumPad
                  value={activeQty === 'good' ? good : scrap}
                  onChange={(v) => (activeQty === 'good' ? setGood(digitsOnly(v)) : setScrap(digitsOnly(v)))}
                  maxLength={7}
                  disabled={busy}
                />
                <button type="submit" className="mes-btn mes-btn-primary kiosk-cta" disabled={!canSign}>
                  {busy ? 'Signing…' : job && !jobMeetsGoal ? 'Sign job card' : 'Sign lot card'}
                </button>
              </div>
            </form>
          ) : null}

          {step === 'signed' && result ? (
            <div className="kiosk-screen kiosk-screen-center kiosk-signed">
              <span className="kiosk-signed-icon">
                <CheckCircle2 size={72} strokeWidth={1.75} />
              </span>
              <h2 className="kiosk-title">
                {result.job_progress
                  ? 'Recorded on the job card'
                  : result.new_lot
                    ? "Today's goal met — lot card created"
                    : 'Lot card signed'}
              </h2>
              {result.job_progress ? (
                <>
                  <span className="kiosk-lot-pill is-large">
                    {result.good_so_far} / {result.goal}
                  </span>
                  <p className="kiosk-sub">
                    {result.component_label ? `${result.component_label}: ` : ''}the lot card is made when today&apos;s
                    goal is met.
                  </p>
                </>
              ) : (
                <span className="kiosk-lot-pill is-large">{result.lot?.lot_number}</span>
              )}
              {result.new_lot ? (
                <p className="kiosk-sub">
                  {result.good_so_far ? `${result.good_so_far} pieces on this lot. ` : ''}Write this number on the lot
                  card, or print it now.
                </p>
              ) : null}
              <dl className="kiosk-signed-facts">
                <div>
                  <dt>Signed by</dt>
                  <dd>{result.employee?.full_name || '—'}</dd>
                </div>
                <div>
                  <dt>Operation</dt>
                  <dd>{result.operation_label}</dd>
                </div>
                <div>
                  <dt>Quantity</dt>
                  <dd>
                    {result.signature?.good_qty} good
                    {Number(result.signature?.scrap_qty) ? ` · ${result.signature.scrap_qty} rejected` : ''}
                  </dd>
                </div>
                <div>
                  <dt>{result.completed_operation ? 'Next' : result.job_progress ? "Left for today's goal" : 'Left here'}</dt>
                  <dd>
                    {result.completed_operation
                      ? result.lot?.next_operation_label || '—'
                      : `${result.remaining_after} piece${result.remaining_after === 1 ? '' : 's'}`}
                  </dd>
                </div>
              </dl>
              <div className="kiosk-signed-actions">
                {printData && !printData.overflow ? (
                  <button type="button" className="mes-btn mes-btn-secondary kiosk-cta" onClick={() => setPrintOpen(true)}>
                    <Printer size={18} />
                    {result.new_lot ? 'Print lot card' : 'Print this line'}
                  </button>
                ) : null}
                {!result.new_lot && !result.completed_operation && !result.job_progress ? (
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

        <SidePanel board={board} loading={boardLoading} worker={worker} />
      </div>

      {printOpen && printData && !printData.overflow ? (
        <ShopCardPrintDialog
          eyebrow={result.new_lot ? 'New lot card' : 'Next operation'}
          title={result.new_lot ? 'Print the lot card' : 'Print date, operator & qty'}
          subtitle={
            result.new_lot
              ? 'All operations from the activity flow are printed with this first line filled in.'
              : 'Feed the same lot card, same orientation. Only this operation’s line is printed.'
          }
          onConfirmPrinted={() => {
            setPrintOpen(false);
          }}
        >
          <LotCardSheet
            lotNumber={result.lot?.lot_number}
            componentName={result.lot?.component_label}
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
