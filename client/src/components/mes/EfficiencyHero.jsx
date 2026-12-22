export function getEfficiencyMood(efficiency, opsCompletedToday, hasActive) {
  if (efficiency >= 80 && opsCompletedToday >= 1) return 'good';
  if (efficiency >= 50 || (opsCompletedToday >= 1 && efficiency < 80)) return 'ok';
  if (efficiency < 50 && (opsCompletedToday === 0 || hasActive)) return 'low';
  return 'ok';
}

export const MOOD_META = {
  good: { emoji: '🙂', label: 'On track', className: 'is-good' },
  ok: { emoji: '😐', label: 'Steady pace', className: 'is-ok' },
  low: { emoji: '☹️', label: 'Needs attention', className: 'is-low' },
};

export default function EfficiencyHero({
  efficiency,
  good,
  goal,
  opsCompletedToday,
  hasActive,
  className = '',
}) {
  const mood = getEfficiencyMood(efficiency, opsCompletedToday, hasActive);
  const meta = MOOD_META[mood];
  return (
    <section
      className={`mt-efficiency-hero ${meta.className}${className ? ` ${className}` : ''}`}
      aria-label="Efficiency index"
    >
      <span className="mt-efficiency-emoji" role="img" aria-label={meta.label}>
        {meta.emoji}
      </span>
      <div className="mt-efficiency-body">
        <p className="mt-efficiency-label">Efficiency index</p>
        <p className="mt-efficiency-value">{efficiency}%</p>
        <p className="mt-efficiency-sub">
          {opsCompletedToday} op{opsCompletedToday === 1 ? '' : 's'} done · {Number(good)} /{' '}
          {Number(goal)} good vs goal
        </p>
      </div>
    </section>
  );
}
