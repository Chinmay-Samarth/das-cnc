import { Check, ClipboardCheck, Cog, Sparkles } from 'lucide-react';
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
    return (
      <section className="kiosk-lot-summary">
        <div className="kiosk-lot-head">
          <span className="kiosk-lot-pill is-new">
            <Sparkles size={16} />
            New lot
          </span>
          {job.component_number ? <span className="kiosk-tag">{job.component_number}</span> : null}
        </div>
        <h2 className="kiosk-lot-component">{job.component_name || job.component_label || 'Component'}</h2>
        <p className="kiosk-lot-op">
          {job.is_inspection ? <ClipboardCheck size={18} /> : <Cog size={18} />}
          {job.operation_label}
        </p>
        <div className="kiosk-stats">
          <Stat label="Due today" value={job.remaining} tone="brand" />
        </div>
        <p className="kiosk-hint">A lot card number is created and printed when you sign.</p>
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
