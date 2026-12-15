import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import api from '../api/client';
import { EmptyState, PageHeader } from '../components/mes';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import RmCommercialRateTracker from './RmCommercialRateTracker';

function mapPickerOption(record) {
  const material =
    record.material ||
    record.title ||
    [record.grade, record.rm_id].filter(Boolean).join(' · ') ||
    record.label ||
    '(unnamed)';
  const diameter =
    record.diameter ||
    (record.size
      ? /^Ø|dia/i.test(record.size)
        ? record.size
        : `Ø ${record.size}`
      : '');
  const subtitle =
    record.subtitle ||
    [diameter, record.characteristics].filter(Boolean).join(' · ');
  return {
    value: record.id,
    label: record.label || [material, diameter].filter(Boolean).join(' · '),
    title: material,
    subtitle: subtitle || 'Raw material',
    typeLabel: diameter ? 'Dia' : 'RM',
  };
}

export default function RawMaterialRateTrackingPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const recordId = searchParams.get('record') || '';
  const [selectedLabel, setSelectedLabel] = useState('');

  useEffect(() => {
    if (!recordId) {
      setSelectedLabel('');
      return undefined;
    }

    let mounted = true;
    api
      .get('/masters/raw-material/rate-tracking', {
        params: { search: '', limit: 100 },
      })
      .then(({ data }) => {
        if (!mounted) return;
        const rows = Array.isArray(data?.records) ? data.records : [];
        const hit = rows.find((r) => String(r.id) === String(recordId));
        if (hit) {
          const opt = mapPickerOption(hit);
          setSelectedLabel(opt.label);
          return;
        }
        return api.get('/masters/raw-material/lookup', {
          params: { record_id: recordId },
        });
      })
      .then((res) => {
        if (!mounted || !res) return;
        const row = Array.isArray(res.data) ? res.data[0] : res.data;
        if (row?.label) setSelectedLabel(row.label);
      })
      .catch(() => {
        if (mounted) setSelectedLabel('');
      });

    return () => {
      mounted = false;
    };
  }, [recordId]);

  const fetchOptions = useCallback(async (query) => {
    const { data } = await api.get('/masters/raw-material/rate-tracking', {
      params: {
        search: query?.trim() || undefined,
        limit: 50,
      },
    });
    return Array.isArray(data?.records) ? data.records : [];
  }, []);

  const setRecord = useCallback(
    (nextId, option) => {
      if (!nextId) {
        setSearchParams({}, { replace: true });
        setSelectedLabel('');
        return;
      }
      const mapped = option ? mapPickerOption(option.raw || option) : null;
      const label = mapped?.label || option?.label || '';
      if (label) setSelectedLabel(label);
      setSearchParams({ record: nextId }, { replace: true });
    },
    [setSearchParams]
  );

  const masterLink = useMemo(() => {
    if (!recordId) return null;
    return `/masters/raw-material/records/${recordId}?tab=commercials`;
  }, [recordId]);

  return (
    <main className="mes-shell rm-rate-page">
      <PageHeader
        eyebrow="Purchase"
        title="Raw material rate tracking"
        subtitle="Pick a material to compare supplier rates and price history."
        actions={
          masterLink ? (
            <Link to={masterLink} className="mes-btn mes-btn-secondary">
              <ExternalLink size={14} aria-hidden />
              Open master record
            </Link>
          ) : null
        }
      />

      <section className="rm-rate-page-picker">
        <label>
          Raw material
          <FormSearchSelect
            value={recordId}
            onChange={setRecord}
            fetchOptions={fetchOptions}
            mapOption={mapPickerOption}
            searchable
            clearable
            placeholder="Search material, grade, or diameter…"
            selectedLabel={selectedLabel}
            emptyMessage="No matching raw materials"
          />
        </label>
      </section>

      <section className="rm-rate-page-body">
        {recordId ? (
          <RmCommercialRateTracker
            key={recordId}
            slug="raw-material"
            recordId={recordId}
          />
        ) : (
          <EmptyState
            title="Select a raw material"
            description="Search by material (e.g. aluminium) or diameter to open supplier rates."
          />
        )}
      </section>
    </main>
  );
}
