export function getEfficiencyMood(efficiency, opsCompletedToday, hasActive) {
  if (efficiency >= 80 && opsCompletedToday >= 1) return 'good';
  if (efficiency >= 50 || (opsCompletedToday >= 1 && efficiency < 80)) return 'ok';
  if (efficiency < 50 && (opsCompletedToday === 0 || hasActive)) return 'low';
  return 'ok';
}

/** Mood from efficiency against goal, using admin thresholds ({ good_min_pct, ok_min_pct }). */
export function getGoalMood(efficiency, thresholds = {}) {
  if (efficiency == null || !Number.isFinite(Number(efficiency))) return 'ok';
  const good = Number(thresholds.good_min_pct ?? 80);
  const ok = Number(thresholds.ok_min_pct ?? 50);
  if (efficiency >= good) return 'good';
  if (efficiency >= ok) return 'ok';
  return 'low';
}

export const MOOD_META = {
  good: { emoji: '🙂', label: 'On track', className: 'is-good' },
  ok: { emoji: '😐', label: 'Steady pace', className: 'is-ok' },
  low: { emoji: '☹️', label: 'Needs attention', className: 'is-low' },
};

/**
 * Pass `thresholds` to drive the mood from efficiency vs goal (kiosk); without it
 * the legacy ops-completed rule is used.
 */
export default function EfficiencyHero({
  efficiency,
  good,
  goal,
  opsCompletedToday,
  hasActive,
  thresholds = null,
  label = 'Efficiency index',
  sub = null,
  className = '',
}) {
  const mood = thresholds
    ? getGoalMood(efficiency, thresholds)
    : getEfficiencyMood(efficiency, opsCompletedToday, hasActive);
  const meta = MOOD_META[mood];
  const hasValue = efficiency != null && Number.isFinite(Number(efficiency));
  return (
    <section
      className={`mt-efficiency-hero ${meta.className}${className ? ` ${className}` : ''}`}
      aria-label={label}
    >
      <span className="mt-efficiency-emoji" role="img" aria-label={meta.label}>
        {meta.emoji}
      </span>
      <div className="mt-efficiency-body">
        <p className="mt-efficiency-label">{label}</p>
        <p className="mt-efficiency-value">{hasValue ? `${efficiency}%` : '—'}</p>
        <p className="mt-efficiency-sub">
          {sub ??
            `${opsCompletedToday} op${opsCompletedToday === 1 ? '' : 's'} done · ${Number(good)} / ${Number(goal)} good vs goal`}
        </p>
      </div>
    </section>
  );
}
