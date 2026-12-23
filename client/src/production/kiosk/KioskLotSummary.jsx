import { Check, ClipboardCheck, Cog, Sparkles } from 'lucide-react';
import { KioskJobEntries, jobEfficiency } from './KioskJobTile';

function Stat({ label, value, tone }) {
  return (
    <div className={`kiosk-stat${tone ? ` is-${tone}` : ''}`}>
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

/** Lot (or new-lot job) the worker is about to sign for. */
export default function KioskLotSummary({ info, job }) {
  if (job) {
    const { pct, mood } = jobEfficiency(job);
    return (
      <section className="kiosk-lot-summary">
        <div className="kiosk-lot-head">
          <span className="kiosk-lot-pill is-new">
            <Sparkles size={16} />
            {job.card_number || 'Job card'}
          </span>
          <span className={`kiosk-job-mood ${mood.className}`} title={mood.label}>
            <i role="img" aria-label={mood.label}>
              {mood.emoji}
            </i>
            {pct}%
          </span>
        </div>
        <h2 className="kiosk-lot-component">{job.component_label || 'Component'}</h2>
        <p className="kiosk-lot-op">
          {job.is_inspection ? <ClipboardCheck size={18} /> : <Cog size={18} />}
          {job.operation_label}
          <span className="kiosk-tag">First operation</span>
        </p>
        <div className="kiosk-stats">
          <Stat label="Today's goal" value={job.goal} />
          <Stat label="Good so far" value={job.good} />
          <Stat label="Still to make" value={job.remaining} tone="brand" />
        </div>
        <KioskJobEntries entries={job.entries} limit={4} />
        <p className="kiosk-hint">The lot card number is created once today&apos;s goal is met.</p>
      </section>
    );
  }

  if (!info) return null;
  const { lot, operation } = info;
  return (
    <section className="kiosk-lot-summary">
      <div className="kiosk-lot-head">
        <span className="kiosk-lot-pill">{lot.lot_number}</span>
        {lot.card_number ? <span className="kiosk-tag">{lot.card_number}</span> : null}
      </div>
      <h2 className="kiosk-lot-component">{lot.component_label || 'Component'}</h2>
      {operation ? (
        <p className="kiosk-lot-op">
          {operation.is_inspection ? <ClipboardCheck size={18} /> : <Cog size={18} />}
          {operation.label}
          <span className="kiosk-tag">{operation.is_inspection ? 'Inspection' : 'Operation'}</span>
        </p>
      ) : null}
      <div className="kiosk-stats">
        <Stat label="Lot qty" value={info.target} />
        <Stat label="Entered here" value={info.done_good + info.done_scrap} />
        <Stat label="Remaining" value={info.remaining} tone="brand" />
      </div>
      {info.previous_op ? (
        <p className="kiosk-hint">
          Previous: {info.previous_op.label} — {info.previous_op.good_qty} good
        </p>
      ) : null}
      {Array.isArray(info.timeline) && info.timeline.length ? (
        <ol className="kiosk-timeline" aria-label="Operations on this lot card">
          {info.timeline.map((stop) => (
            <li
              key={stop.node_id}
              className={`kiosk-timeline-stop${stop.done ? ' is-done' : ''}${stop.current ? ' is-current' : ''}`}
              title={stop.entries
                .map((e) => `${e.employee_name || '—'}: ${e.good_qty} good${e.scrap_qty ? `, ${e.scrap_qty} rejected` : ''}`)
                .join('\n')}
            >
              <span className="kiosk-timeline-dot">{stop.done ? <Check size={12} /> : null}</span>
              <span className="kiosk-timeline-label">{stop.label}</span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
