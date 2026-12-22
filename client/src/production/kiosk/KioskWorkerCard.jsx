import { UserRound } from 'lucide-react';
import { mediaUrl } from '../../utils/mediaUrl';

function initials(name) {
  return String(name || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
}

/** Side panel ID badge for the worker signing right now. */
export default function KioskWorkerCard({ worker }) {
  const employee = worker?.employee;

  if (!employee) {
    return (
      <section className="kiosk-panel kiosk-badge is-empty" aria-label="Worker">
        <span className="kiosk-badge-photo is-placeholder">
          <UserRound size={40} />
        </span>
        <p className="kiosk-hint">Enter a punching code to see the worker here.</p>
      </section>
    );
  }

  const photo = employee.img_url ? mediaUrl(employee.img_url) : null;

  return (
    <section className="kiosk-panel kiosk-badge" aria-label="Worker" key={employee.id}>
      {photo ? (
        <img className="kiosk-badge-photo" src={photo} alt={`${employee.full_name} photo`} />
      ) : (
        <span className="kiosk-badge-photo is-placeholder">{initials(employee.full_name)}</span>
      )}
      <div className="kiosk-badge-info">
        <div className="kiosk-badge-line">
          <strong className="kiosk-badge-name">{employee.full_name}</strong>
          <strong className="kiosk-badge-code" aria-label="Employee code">
            {employee.employee_code}
          </strong>
        </div>
        {employee.job_description ? <span className="kiosk-badge-role">{employee.job_description}</span> : null}
      </div>
    </section>
  );
}
