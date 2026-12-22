import { useEffect, useState } from 'react';
import { Delete } from 'lucide-react';

const DIGIT_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'clear', '0', 'back'];
const LETTER_KEYS = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'digits', 'back'];

/**
 * Touch keypad. Buttons never take focus, so the field the worker is typing in
 * (or a barcode scanner writing into it) keeps the caret.
 *
 * `letterSlots`: the first N characters may be letters — the pad opens on letters
 * and flips to digits once those N characters are typed.
 */
export default function KioskNumPad({ value, onChange, maxLength = 10, disabled = false, letterSlots = 0 }) {
  const current = String(value ?? '');
  const [mode, setMode] = useState(letterSlots > 0 ? 'letters' : 'digits');

  useEffect(() => {
    if (!letterSlots) return;
    setMode(current.length < letterSlots ? 'letters' : 'digits');
  }, [current.length, letterSlots]);

  function press(key) {
    if (disabled) return;
    if (key === 'clear') onChange('');
    else if (key === 'back') onChange(current.slice(0, -1));
    else if (key === 'digits') setMode('digits');
    else if (key === 'letters') setMode('letters');
    else if (current.length < maxLength) onChange(current + key);
  }

  const keys =
    mode === 'letters'
      ? LETTER_KEYS
      : letterSlots > 0 && current.length < letterSlots
        ? DIGIT_KEYS.map((k) => (k === 'clear' ? 'letters' : k))
        : DIGIT_KEYS;

  function label(key) {
    if (key === 'back') return <Delete size={24} />;
    if (key === 'clear') return 'Clear';
    if (key === 'digits') return '123';
    if (key === 'letters') return 'ABC';
    return key;
  }

  return (
    <div
      className={`kiosk-numpad${mode === 'letters' ? ' is-letters' : ''}`}
      role="group"
      aria-label={mode === 'letters' ? 'Letter pad' : 'Number pad'}
    >
      {keys.map((key) => (
        <button
          key={key}
          type="button"
          className={`kiosk-numpad-key${['clear', 'back', 'digits', 'letters'].includes(key) ? ' is-action' : ''}`}
          disabled={disabled}
          tabIndex={-1}
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => press(key)}
          aria-label={
            key === 'back'
              ? 'Delete last character'
              : key === 'clear'
                ? 'Clear'
                : key === 'digits'
                  ? 'Show numbers'
                  : key === 'letters'
                    ? 'Show letters'
                    : key
          }
        >
          {label(key)}
        </button>
      ))}
    </div>
  );
}
