import { CalendarCheck, CalendarClock, RotateCcw } from 'lucide-react';
import { TruncatedText } from '../components/mes';
import { formatDisplayDate } from '../utils/dateFormat';

function parseYmd(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(str || ''));
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/** Date of the n-th working day (Sundays off) counting `fromStr` as day 0, matching the server planner. */
function workingDayFrom(fromStr, n) {
  const d = parseYmd(fromStr) || new Date();
  if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
  let left = Math.max(0, n);
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) left -= 1;
  }
  return d.toISOString().slice(0, 10);
}

function qty(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

/**
 * Lays the campaigns end to end from the plan start using each component's daily goal,
 * so the slider shows days and dates instantly while the server preview catches up.
 */
export function scheduleWithGoals(campaigns, goals, startDate) {
  let offset = 0;
  return (campaigns || []).map((c) => {
    const demand = Math.max(0, Number(c.demand_qty) || 0);
    const goal = Math.max(1, Math.floor(Number(goals[c.master_record_id] ?? c.daily_goal) || 1));
    const days = demand > 0 ? Math.ceil(demand / goal) : 0;
    const start = workingDayFrom(startDate, offset);
    const end = workingDayFrom(startDate, offset + Math.max(1, days) - 1);
    const row = { ...c, goal, days, start, end, start_offset_days: offset, production_days: days };
    row.planned_start = start;
    row.planned_end = end;
    offset += days;
    return row;
  });
}

function GoalCard({ row, cover, onGoal }) {
  const demand = Math.max(1, Math.ceil(Number(row.demand_qty) || 1));
  const max = Math.max(demand, row.goal);
  const pct = max > 1 ? ((row.goal - 1) / (max - 1)) * 100 : 100;
  const lateForDue = row.earliest_due && row.end > row.earliest_due;
  const suggested = Number(row.suggested_daily_goal) || null;
  const stock = (Number(row.fg_stock) || 0) + (Number(row.wip_stock) || 0);

  return (
    <li className={`hp-goal-card${lateForDue ? ' is-late' : ''}`}>
      <div className="hp-goal-top">
        <span className="hp-goal-rank">#{row.demand_rank}</span>
        <div className="hp-goal-title">
          <strong>
            <TruncatedText>{row.component_label || row.master_record_id}</TruncatedText>
          </strong>
          <span className="hp-goal-meta">
            {qty(row.demand_qty)} to produce
            {stock > 0 ? ` · ${qty(stock)} in stock` : ''}
            {row.earliest_due ? ` · due ${formatDisplayDate(row.earliest_due)}` : ''}
          </span>
        </div>
        {cover}
      </div>

      <div className="hp-goal-control">
        <div className="hp-goal-label">
          <span>Daily goal</span>
          <label className="hp-goal-input">
            <input
              type="number"
              min={1}
              max={max}
              value={row.goal}
              onChange={(e) => onGoal(row.master_record_id, e.target.value)}
              aria-label={`Daily goal for ${row.component_label || 'component'}`}
            />
            <span>pcs / day</span>
          </label>
        </div>
        <input
          type="range"
          className="hp-goal-slider"
          min={1}
          max={max}
          step={1}
          value={row.goal}
          style={{ '--hp-fill': `${pct}%` }}
          onChange={(e) => onGoal(row.master_record_id, e.target.value)}
          aria-label={`Daily goal slider for ${row.component_label || 'component'}`}
        />
        <div className="hp-goal-scale">
          <span>1</span>
          {suggested && suggested !== row.goal ? (
            <button type="button" className="hp-goal-reset" onClick={() => onGoal(row.master_record_id, suggested)}>
              <RotateCcw size={12} />
              Even pace · {qty(suggested)}/day
            </button>
          ) : null}
          <span>{qty(max)}</span>
        </div>
      </div>

      <div className="hp-goal-foot">
        <span className="hp-goal-chip">
          <strong>{row.days}</strong> working day{row.days === 1 ? '' : 's'}
        </span>
        <span className="hp-goal-chip">
          {formatDisplayDate(row.start)} → {formatDisplayDate(row.end)}
        </span>
        <span className={`hp-goal-chip ${lateForDue ? 'is-warn' : 'is-ok'}`}>
          {lateForDue ? <CalendarClock size={13} /> : <CalendarCheck size={13} />}
          {lateForDue ? 'Finishes after due date' : row.earliest_due ? 'Ready before due' : 'On plan'}
        </span>
      </div>
    </li>
  );
}

export default function HorizonGoalList({ rows, horizonDays, horizonEnd, renderCover, onGoal }) {
  const totalDays = rows.reduce((sum, r) => sum + r.days, 0);
  const finish = rows.length ? rows[rows.length - 1].end : null;
  const fits = !horizonEnd || !finish || finish <= horizonEnd;
  const usePct = horizonDays > 0 ? Math.min(100, Math.round((totalDays / horizonDays) * 100)) : 0;

  return (
    <div className="hp-goals">
      <div className={`hp-goal-summary${fits ? '' : ' is-over'}`}>
        <div>
          <span className="hp-goal-summary-label">Plan finishes</span>
          <strong>{finish ? formatDisplayDate(finish) : '—'}</strong>
        </div>
        <div className="hp-goal-summary-bar" aria-hidden="true">
          <span style={{ width: `${fits ? usePct : 100}%` }} />
        </div>
        <div className="hp-goal-summary-side">
          <strong>
            {totalDays}
            {horizonDays ? ` / ${horizonDays}` : ''}
          </strong>
          <span>{fits ? 'working days used' : `runs past ${formatDisplayDate(horizonEnd)}`}</span>
        </div>
      </div>
      <p className="hp-goal-hint">
        Slide to set how many pieces the work center commits to each day. Every working day becomes a daily
        commitment the manager sees in My Today, and workers enter it at the lot card kiosk.
      </p>
      <ul className="hp-goal-list">
        {rows.map((row) => (
          <GoalCard key={row.master_record_id} row={row} cover={renderCover(row)} onGoal={onGoal} />
        ))}
      </ul>
    </div>
  );
}