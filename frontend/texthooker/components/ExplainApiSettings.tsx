import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'
import { Button, Callout, Input, SettingsRow } from '@kit'

interface ApiConfig {
  baseUrl: string
  model: string
  hasKey: boolean
}

export function ExplainApiSettings() {
  const [config, setConfig] = useState<ApiConfig | null>(null)
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null)

  useEffect(() => {
    let active = true
    void invoke<ApiConfig>('explain_api_config').then(
      (value) => {
        if (active) setConfig(value)
      },
      (error: unknown) => {
        if (active) setFeedback({ text: String(error), error: true })
      }
    )
    return () => {
      active = false
    }
  }, [])

  async function submit(action: 'save' | 'check' | 'remove') {
    if (!config || busy) return
    setBusy(true)
    setFeedback(null)
    const args = { baseUrl: config.baseUrl, model: config.model, key: key.trim() || null }
    try {
      if (action === 'check') {
        await invoke('explain_api_check', args)
        setFeedback({ text: 'Connected. The model is available.', error: false })
      } else {
        const saved =
          action === 'save'
            ? await invoke<ApiConfig>('explain_api_save', args)
            : await invoke<ApiConfig>('explain_api_remove_key')
        setConfig(saved)
        setKey('')
        setFeedback({ text: action === 'save' ? 'Saved on this device.' : 'API key removed.', error: false })
      }
    } catch (error) {
      setFeedback({ text: String(error), error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      {config && (
        <>
          <SettingsRow label="Base URL" controlId="explain-api-url">
            <Input
              id="explain-api-url"
              mono
              value={config.baseUrl}
              disabled={busy}
              onChange={(event) => {
                setConfig({ ...config, baseUrl: event.target.value })
                setFeedback(null)
              }}
            />
          </SettingsRow>
          <SettingsRow label="API key" controlId="explain-api-key" description="Stored on this device.">
            <Input
              id="explain-api-key"
              type="password"
              autoComplete="off"
              disabled={busy}
              value={key}
              placeholder={config.hasKey ? 'Key saved' : 'Enter an API key'}
              onChange={(event) => {
                setKey(event.target.value)
                setFeedback(null)
              }}
            />
          </SettingsRow>
          <SettingsRow label="Model" controlId="explain-api-model">
            <Input
              id="explain-api-model"
              mono
              value={config.model}
              disabled={busy}
              onChange={(event) => {
                setConfig({ ...config, model: event.target.value })
                setFeedback(null)
              }}
            />
          </SettingsRow>
          <SettingsRow label="API configuration">
            <Button size="sm" disabled={busy} onClick={() => void submit('save')}>
              Save
            </Button>
            <Button size="sm" disabled={busy || (!config.hasKey && !key.trim())} onClick={() => void submit('check')}>
              Check connection
            </Button>
            {config.hasKey && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void submit('remove')}>
                Remove key
              </Button>
            )}
          </SettingsRow>
        </>
      )}
      {feedback && (
        <div role="status">{feedback.error ? <Callout tone="danger">{feedback.text}</Callout> : feedback.text}</div>
      )}
    </>
  )
}
