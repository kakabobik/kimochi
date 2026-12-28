/* eslint @typescript-eslint/explicit-function-return-type: "off" -- Plain JS runtime glue. */

/** Pointer scans use a matched query. Controller lookups provide the match separately from lookahead. */
export function lookupContext(details) {
  if (details?.params?.type !== 'terms') return null
  const word = (details.kimochiMatchedText ?? details.params.query)?.trim()
  const sentence = details.state?.sentence
  if (!word || !sentence?.text?.trim()) return null
  return { word, sentence: sentence.text, offset: Number.isSafeInteger(sentence.offset) ? sentence.offset : null }
}

/** Adds controls to Kimochi-hosted Yomitan frames while leaving dictionary entries intact. */
export function createYomitanContext(invoke, enabled) {
  const active = new WeakMap()
  return (popup, details, ready = true) => {
    if (popup.depth > 0) return
    const lookup = enabled() ? lookupContext(details) : null
    const id = lookup && JSON.stringify(lookup)
    const previous = active.get(popup)
    if (previous?.id === id) return
    previous?.dispose()
    active.delete(popup)
    if (!lookup || !ready) return

    const frame = popup._frame
    let doc
    try {
      doc = frame?.contentDocument
    } catch {
      return
    }
    if (!doc?.documentElement) return
    const section = doc.createElement('section')
    section.dataset.kimochiWordContext = ''
    section.style.cssText = 'padding: .5em .75em; border-bottom: 1px solid currentColor'
    const explain = doc.createElement('button')
    explain.type = 'button'
    explain.textContent = 'Объяснить в контексте'
    const save = doc.createElement('button')
    save.type = 'button'
    save.textContent = 'Сохранить в Anki'
    save.hidden = true
    const answer = doc.createElement('p')
    answer.hidden = true
    answer.style.margin = '.5em 0'
    const status = doc.createElement('div')
    status.setAttribute('role', 'status')
    section.append(explain, answer, save, status)

    let result = null
    const current = () => active.get(popup) === entry
    const observer = new MutationObserver(mount)
    const entry = {
      id,
      dispose() {
        observer.disconnect()
        frame.removeEventListener('load', teardown)
        section.remove()
      }
    }
    function teardown() {
      if (!current()) return
      entry.dispose()
      active.delete(popup)
    }
    function mount() {
      const body = doc.getElementById('content-body')
      if (current() && body && section.parentElement !== body) body.prepend(section)
    }

    explain.addEventListener('click', async () => {
      if (!current() || explain.disabled) return
      explain.disabled = true
      status.textContent = 'DeepSeek подбирает значение…'
      try {
        result = await invoke('explain_word_context', { lookup })
        if (!current()) return
        answer.textContent = `${result.expression} — ${result.meaning}. ${result.explanation}`
        answer.hidden = false
        save.hidden = false
        status.textContent = ''
      } catch (error) {
        if (current()) {
          status.textContent = String(error)
          explain.disabled = false
        }
      }
    })
    save.addEventListener('click', async () => {
      if (!current() || !result || save.disabled) return
      save.disabled = true
      status.textContent = 'Сохраняю в Anki…'
      try {
        await invoke('save_word_context', {
          expression: result.expression,
          meaning: result.meaning,
          sentence: lookup.sentence
        })
        if (current()) status.textContent = 'Сохранено в Anki.'
      } catch (error) {
        if (current()) {
          const message = String(error)
          const duplicate = /duplicate/i.test(message)
          status.textContent = duplicate ? 'Это значение уже есть в Anki.' : `Anki: ${message}`
          save.disabled = duplicate
        }
      }
    })
    active.set(popup, entry)
    frame.addEventListener('load', teardown, { once: true })
    observer.observe(doc.documentElement, { childList: true, subtree: true })
    mount()
  }
}
