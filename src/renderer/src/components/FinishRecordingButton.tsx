import { useState } from 'react'
import { Square } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { ActionButton } from './ActionButton'

export function FinishRecordingButton({ id, compact = false }: { id: string; compact?: boolean }) {
  const { t } = useTranslation()
  const [finishing, setFinishing] = useState(false)
  const [error, setError] = useState('')
  const finish = async () => {
    setFinishing(true)
    setError('')
    try {
      const result = await window.api.finishLiveRecording(id)
      if (!result.ok) throw new Error(result.error || t('status.finishUnavailable'))
    } catch (cause) {
      setFinishing(false)
      setError(cause instanceof Error ? cause.message : t('status.finishUnavailable'))
    }
  }
  const label = t(finishing ? 'status.savingRecording' : 'status.finishRecording')
  return <div>
    {compact ? <ActionButton icon={Square} title={label} disabled={finishing} onClick={() => void finish()} /> :
      <button type="button" className="v-button-primary w-full" disabled={finishing} onClick={() => void finish()}>{label}</button>}
    {error && <p role="alert" className="text-xs text-error">{error}</p>}
  </div>
}
