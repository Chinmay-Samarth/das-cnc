import { useEffect, useState } from 'react';
import api from '../api/client';
import FormSearchSelect from '../components/shared/FormSearchSelect';

export default function SupplierSelect({
  value,
  label = '',
  onChange,
  disabled = false,
  placeholder = 'Search supplier…',
}) {
  const [options, setOptions] = useState([]);
  const [search, setSearch] = useState(label || '');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!value && label && !search) {
      setSearch(label);
    }
  }, [label, value, search]);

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
          setSearch('');
          onChange({
            id: '',
            label: '',
            credit_period_days: null,
          });
          return;
        }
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
      search={search}
      onSearchChange={setSearch}
      loading={loading}
      emptyMessage="No suppliers found"
      className="form-search-select"
      clearable
    />
  );
}
