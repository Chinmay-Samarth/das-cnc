import { useEffect, useRef, useState } from 'react';
import api from '../api/client';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import { peelInvoiceNoise, resolveSupplierFromKnown } from './matchSupplierName';

function seedSearchFromLabel(label) {
  const raw = String(label || '').trim();
  return peelInvoiceNoise(raw) || raw;
}

export default function SupplierSelect({
  value,
  label = '',
  onChange,
  disabled = false,
  placeholder = 'Search supplier…',
  /** Called with the typed name when the user picks Create. */
  onCreate = null,
}) {
  const [options, setOptions] = useState([]);
  const [search, setSearch] = useState(() => (value ? '' : seedSearchFromLabel(label)));
  const [loading, setLoading] = useState(false);
  // After the user hits X, never reseed search from a stale label prop.
  const clearedRef = useRef(false);
  const autoMatchedRef = useRef(false);
  const syncedRef = useRef({ value, label });

  useEffect(() => {
    if (value) autoMatchedRef.current = true;
  }, [value]);

  // Reseed only when the selection or suggested name changes, never while typing.
  useEffect(() => {
    const prev = syncedRef.current;
    if (prev.value === value && prev.label === label) return;
    syncedRef.current = { value, label };
    if (clearedRef.current) {
      if (!label && !value) clearedRef.current = false;
      return;
    }
    if (value) setSearch('');
    else if (label) setSearch(seedSearchFromLabel(label));
  }, [label, value]);

  useEffect(() => {
    if (autoMatchedRef.current || value || !label || !options.length) return;
    if (clearedRef.current) return;
    const seeded = seedSearchFromLabel(label);
    const typed = String(search || '').trim();
    if (typed && typed !== seeded && typed !== String(label).trim()) return;
    const hit = resolveSupplierFromKnown(label, options);
    if (!hit) return;
    autoMatchedRef.current = true;
    onChange({
      id: hit.value || hit.id,
      label: hit.name || hit.label,
      credit_period_days: hit.credit_period_days ?? null,
    });
  }, [options, value, label, search, onChange]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      api
        .get('/suppliers/lookup', { params: { search: search.trim() } })
        .then(({ data }) => {
          if (cancelled) return;
          const rows = Array.isArray(data?.results) ? data.results : [];
          setOptions(
            rows.map((row) => ({
              value: row.id,
              label: row.label || row.name,
              credit_period_days: row.credit_period_days ?? null,
              name: row.name,
              GSTIN: row.GSTIN,
            }))
          );
        })
        .catch(() => {
          if (!cancelled) setOptions([]);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [search]);

  return (
    <FormSearchSelect
      value={value || ''}
      selectedLabel={label}
      onChange={(next) => {
        const cleared = next == null || next === '';
        if (cleared) {
          clearedRef.current = true;
          setSearch('');
          onChange({
            id: '',
            label: '',
            credit_period_days: null,
          });
          return;
        }
        clearedRef.current = false;
        const match = options.find((o) => String(o.value) === String(next));
        onChange({
          id: next,
          label: match?.label || match?.name || '',
          credit_period_days: match?.credit_period_days ?? null,
        });
      }}
      options={options}
      placeholder={placeholder}
      disabled={disabled}
      searchable
      inlineSearch
      search={search}
      onSearchChange={(next) => {
        if (next) clearedRef.current = false;
        setSearch(next);
      }}
      loading={loading}
      emptyMessage="No suppliers found"
      className="form-search-select"
      clearable
      onCreate={
        typeof onCreate === 'function'
          ? (name) => {
              clearedRef.current = false;
              setSearch(name);
              onCreate(name);
            }
          : null
      }
      createLabel={(name) => `Create “${name}”`}
    />
  );
}
