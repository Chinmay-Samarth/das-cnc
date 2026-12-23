import { getEfficiencyMood, MOOD_META } from '../../components/mes';

function entryTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

export function jobEfficiency(job) {
  const goal = Number(job?.goal || 0);
  const good = Number(job?.good || 0);
  const pct = goal > 0 ? Math.round((good / goal) * 100) : 0;
  const mood = MOOD_META[getEfficiencyMood(pct, (job?.entries || []).length, true)];
  return { pct, mood };
}

/** Quantities already signed on a daily job card at the kiosk. */
export function KioskJobEntries({ entries, limit = 3 }) {
  const list = entries || [];
  if (!list.length) return <p className="kiosk-job-entries-empty">Nothing entered yet today.</p>;
  const shown = list.slice(0, limit);
  return (
    <ul className="kiosk-job-entries" aria-label="Entered on this job card">
      {shown.map((e) => (
        <li key={e.id}>
          <b>{e.employee_name || e.employee_code || 'Worker'}</b>
          <em>
            {e.good_qty} good{e.scrap_qty ? ` · ${e.scrap_qty} rej` : ''}
          </em>
          <time>{entryTime(e.signed_at)}</time>
        </li>
      ))}
      {list.length > limit ? <li className="kiosk-job-entries-more">+{list.length - limit} more</li> : null}
    </ul>
  );
}

/** Daily commitment / job card tile at the kiosk, styled like the My Today job card. */
export default function KioskJobTile({ job, onPick }) {
  const { pct, mood } = jobEfficiency(job);
  const goal = Number(job.goal || 0);
  const good = Number(job.good || 0);
  return (
    <button
      type="button"
      className={`kiosk-job-tile${job.operator ? '' : ' is-idle'}`}
      onClick={() => onPick(job)}
    >
      <div className="kiosk-job-top">
        <code className="kiosk-job-card-no">{job.card_number || 'Job card'}</code>
        <div className={`kiosk-job-mood ${mood.className}`} title={mood.label}>
          <i role="img" aria-label={mood.label}>
            {mood.emoji}
          </i>
          {pct}%
        </div>
      </div>
      <strong>{job.component_label || 'Component'}</strong>
      <span>{job.operation_label}</span>
      <div className="kiosk-job-progress" aria-label={`${good} of ${goal} good today`}>
        <div className="kiosk-job-progress-bar">
          <div style={{ width: `${Math.min(100, pct)}%` }} />
        </div>
        <small>
          {good} / {goal} good today
        </small>
      </div>
      <KioskJobEntries entries={job.entries} limit={2} />
      <span className="kiosk-job-operator">
        {job.operator ? `On it: ${job.operator.full_name}` : 'Not started — start in My Today'}
      </span>
    </button>
  );
}
