import { Check } from 'lucide-react';

const STEPS = ['Worker', 'Lot card', 'Quantity', 'Signed'];

export default function KioskStepper({ current = 0 }) {
  return (
    <ol className="kiosk-stepper" aria-label="Lot card entry steps">
      {STEPS.map((label, index) => {
        const state = index < current ? 'is-done' : index === current ? 'is-current' : '';
        return (
          <li
            key={label}
            className={`kiosk-step ${state}`}
            aria-current={index === current ? 'step' : undefined}
          >
            <span className="kiosk-step-dot">{index < current ? <Check size={14} /> : index + 1}</span>
            <span className="kiosk-step-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}
