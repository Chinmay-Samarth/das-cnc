import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';

const AUTOSAVE_DELAY_MS = 600;

/** Saves `saveKey` (the current selection) shortly after it stops changing. */
export function useAutoSave({ dirty, saveKey, save, delay = AUTOSAVE_DELAY_MS }) {
  const [status, setStatus] = useState('saved');
  const [tick, setTick] = useState(0);
  const savingRef = useRef(false);
  const lastSavedKeyRef = useRef(null);
  const failedKeyRef = useRef(null);

  useEffect(() => {
    if (!dirty || saveKey === lastSavedKeyRef.current) {
      if (!savingRef.current) setStatus('saved');
      return undefined;
    }
    if (saveKey === failedKeyRef.current) {
      setStatus('error');
      return undefined;
    }
    setStatus('pending');
    const timer = setTimeout(async () => {
      if (savingRef.current) return;
      savingRef.current = true;
      setStatus('saving');
      try {
        await save();
        lastSavedKeyRef.current = saveKey;
        failedKeyRef.current = null;
      } catch {
        failedKeyRef.current = saveKey;
      } finally {
        savingRef.current = false;
        setTick((n) => n + 1);
      }
    }, delay);
    return () => clearTimeout(timer);
  }, [dirty, saveKey, save, tick, delay]);

  const latestRef = useRef({ dirty, saveKey, save });
  latestRef.current = { dirty, saveKey, save };

  useEffect(
    () => () => {
      const latest = latestRef.current;
      if (latest.dirty && latest.saveKey !== lastSavedKeyRef.current && !savingRef.current) {
        latest.save().catch(() => {});
      }
    },
    []
  );

  const retry = useCallback(() => {
    failedKeyRef.current = null;
    setTick((n) => n + 1);
  }, []);

  return { status, retry };
}

export function AutoSaveStatus({ status, onRetry, savedText = 'Saved' }) {
  if (status === 'error') {
    return (
      <span className="wc-autosave is-error">
        <AlertCircle size={14} />
        Couldn’t save
        <button type="button" className="wc-autosave-retry" onClick={onRetry}>
          Retry
        </button>
      </span>
    );
  }
  if (status === 'saving' || status === 'pending') {
    return (
      <span className="wc-autosave is-saving">
        <Loader2 size={14} className="wc-autosave-spin" />
        Saving…
      </span>
    );
  }
  return (
    <span className="wc-autosave is-saved">
      <CheckCircle2 size={14} />
      {savedText}
    </span>
  );
}
