/** Daily commitment the WC manager received, as the worker sees it under "Start a new lot". */
export default function KioskJobTile({ job, onPick }) {
  return (
    <button type="button" className="kiosk-job-tile" onClick={() => onPick(job)}>
      <strong>{job.component_name || job.component_label || 'Component'}</strong>
      {job.component_number ? <code className="kiosk-job-card-no">{job.component_number}</code> : null}
      <span>{job.operation_label}</span>
      <span className="kiosk-job-due">
        <b>{job.remaining}</b> due today
      </span>
    </button>
  );
}
