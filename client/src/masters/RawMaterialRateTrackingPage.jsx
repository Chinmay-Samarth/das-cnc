import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import api from '../api/client';
import { EmptyState, PageHeader } from '../components/mes';
import FormSearchSelect from '../components/shared/FormSearchSelect';
import RmCommercialRateTracker from './RmCommercialRateTracker';

function formatRateSubtitle(record) {
  if (!record) return '';
  const count = Number(record.supplier_count) || 0;
  const rate = Number(record.latest_rate);
  const bits = [];
  if (count > 0) {
    bits.push(`${count} supplier${count === 1 ? '' : 's'}`);
  } else {
    bits.push('No rates yet');
  }
  if (Number.isFinite(rate)) {
    bits.push(
      `₹${rate.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
    );
  }
  return bits.join(' · ');
}

function mapPickerOption(record) {
  return {
    value: record.id,
    label: record.label || '(unnamed)',
    title: record.label || '(unnamed)',
    subtitle: formatRateSubtitle(record),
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
      .get('/masters/raw-material/lookup', { params: { record_id: recordId } })
      .then(({ data }) => {
        if (!mounted) return;
        const row = Array.isArray(data) ? data[0] : data;
        setSelectedLabel(row?.label || '');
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
        limit: 80,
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
      const label =
        option?.label ||
        option?.title ||
        option?.raw?.label ||
        '';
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
    <main className="mes-shell mes-shell-wide rm-rate-page">
      <PageHeader
        eyebrow="Purchase"
        title="Raw material rate tracking"
        subtitle="Select a raw material to compare supplier rates and invoice-observed price history."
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
            placeholder="Search raw materials…"
            selectedLabel={selectedLabel}
            emptyMessage="No raw materials found"
          />
        </label>
      </section>

      <section className="rm-rate-page-body">
        {recordId ? (
          <RmCommercialRateTracker slug="raw-material" recordId={recordId} />
        ) : (
          <EmptyState
            title="Select a raw material"
            description="Choose a material above to see current supplier rates and rate timelines."
          />
        )}
      </section>
    </main>
  );
}
