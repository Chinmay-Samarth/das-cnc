import { useEffect, useRef, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { formatDisplayDate, parseToISODate } from '../../utils/dateFormat';

function maskDigits(raw) {
  const digits = String(raw || '').replace(/\D/g, '').slice(0, 8);
  if (digits.length <= 2) return digits;
  if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
  return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
}

function toText(value) {
  return value ? formatDisplayDate(value, '') : '';
}

/**
 * Date field that always shows dd/mm/yyyy (native date inputs follow the browser locale).
 * Value in and out is YYYY-MM-DD, and onChange receives an event-like
 * `{ target: { name, value } }`, so it drops in for <input type="date">.
 */
export default function DateInput({
  value,
  onChange,
  name,
  id,
  className = '',
  disabled = false,
  required = false,
  min,
  max,
  placeholder = 'dd/mm/yyyy',
  style,
  onBlur,
  ...rest
}) {
  const pickerRef = useRef(null);
  const [text, setText] = useState(() => toText(value));

  useEffect(() => {
    setText(toText(value));
  }, [value]);

  function emit(iso) {
    if ((iso || '') === (value || '')) return;
    onChange?.({ target: { name, value: iso, type: 'date' }, currentTarget: { name, value: iso } });
  }

  function inRange(iso) {
    if (min && iso < min) return false;
    if (max && iso > max) return false;
    return true;
  }

  function handleText(event) {
    const next = maskDigits(event.target.value);
    setText(next);
    if (!next) {
      emit('');
      return;
    }
    if (next.length === 10) {
      const iso = parseToISODate(next);
      if (iso && inRange(iso)) emit(iso);
    }
  }

  function handleBlur(event) {
    const iso = text.length === 10 ? parseToISODate(text) : '';
    if (!iso || !inRange(iso)) setText(toText(value));
    onBlur?.(event);
  }

  function openPicker() {
    const picker = pickerRef.current;
    if (!picker || disabled) return;
    try {
      picker.showPicker();
    } catch {
      picker.focus();
      picker.click();
    }
  }

  return (
    <span className={`date-input${disabled ? ' is-disabled' : ''}`} style={style}>
      <input
        {...rest}
        id={id}
        name={name}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        className={`date-input-text ${className}`.trim()}
        value={text}
        placeholder={placeholder}
        disabled={disabled}
        required={required}
        maxLength={10}
        onChange={handleText}
        onBlur={handleBlur}
      />
      <button
        type="button"
        className="date-input-btn"
        onClick={openPicker}
        disabled={disabled}
        tabIndex={-1}
        aria-label="Open calendar"
      >
        <CalendarDays size={16} />
      </button>
      <input
        ref={pickerRef}
        type="date"
        className="date-input-native"
        tabIndex={-1}
        aria-hidden="true"
        value={value || ''}
        min={min}
        max={max}
        disabled={disabled}
        onChange={(event) => emit(event.target.value)}
      />
    </span>
  );
}
