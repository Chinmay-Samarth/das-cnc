import { useCallback, useEffect, useState } from 'react'
import { Workflow } from 'lucide-react'
import api from '../api/client'
import { useSocket } from '../socket/socketContext'
import { AlertBanner, EmptyState, SkeletonList, StatusBadge } from '../components/mes'

const fmt = (val) =>
  val == null || isNaN(Number(val)) ? '—' : Number(val).toLocaleString('en-IN')

function Qty({ qty, unit }) {
  if (!(Number(qty) > 0)) return <span className="stock-pipeline-empty">—</span>
  return (
    <>
      {fmt(qty)}
      {unit ? <span className="stock-pipeline-unit">{unit}</span> : null}
    </>
  )
}

export default function ComponentStockPipeline({ recordId }) {
  const { subscribe } = useSocket()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)

  const load = useCallback(async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true)
      setError(null)
      const res = await api.get(`/inventory/component/${recordId}/pipeline`)
      setData(res.data)
    } catch (err) {
      setError(err.response?.data?.error || 'Unable to load stock by workflow step.')
    } finally {
      if (!silent) setLoading(false)
    }
  }, [recordId])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    return subscribe('inventory:updated', () => load({ silent: true }))
  }, [subscribe, load])

  if (loading) {
    return <SkeletonList embedded showHeader={false} showFilters={false} rows={6} cols={2} />
  }
  if (error) return <AlertBanner tone="danger">{error}</AlertBanner>
  if (!data) return null

  const { raw_material: rm, steps, finished, in_process_qty: inProcess } = data

  if (!steps.length && !(finished.qty > 0)) {
    return (
      <EmptyState
        icon={Workflow}
        title="No active workflow"
        description="Activate an Activity Work Flow for this component to track stock at each step."
      />
    )
  }

  return (
    <div className="stock-pipeline">
      <dl className="stock-pipeline-summary">
        <div>
          <dt>In process</dt>
          <dd>{fmt(inProcess)}</dd>
        </div>
        <div className="is-finished">
          <dt>Finished</dt>
          <dd>{fmt(finished.qty)}</dd>
        </div>
      </dl>

      <table className="stock-pipeline-table">
        <thead>
          <tr>
            <th scope="col">Step</th>
            <th scope="col" className="stock-pipeline-qty-col">Qty</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>Raw material</td>
            <td className="stock-pipeline-qty-col">
              <Qty qty={rm.qty} unit={rm.unit} />
            </td>
          </tr>
          {steps.map((s) => (
            <tr key={s.key}>
              <td>
                {s.step ? <span className="stock-pipeline-step">{s.step}</span> : null}
                {s.label}
                {s.overdue ? (
                  <StatusBadge status="overdue" className="stock-pipeline-late">
                    {fmt(s.overdue.qty)} overdue · {s.overdue.late_label} late
                  </StatusBadge>
                ) : null}
              </td>
              <td className="stock-pipeline-qty-col">
                <Qty qty={s.qty} />
              </td>
            </tr>
          ))}
          <tr className="is-finished">
            <td>Finished goods</td>
            <td className="stock-pipeline-qty-col">{fmt(finished.qty)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}
