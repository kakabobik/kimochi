import { tokensFromSegmenter } from './word-nav.js'

const english = { code: 'en' }
const cursorScale = 1 / 72

export function createWordExplanation(host, invoke, close, changed) {
  function element(tag, parent, text = '') {
    const node = document.createElement(tag)
    node.textContent = text
    parent.append(node)
    return node
  }

  const root = element('section', host)
  const docked = host.classList.contains('hook-card')
  root.className = docked ? 'cm-word-explain cm-word-explain-inline' : 'cm-history cm-word-explain'
  if (docked) host.setAttribute('data-explaining', '')
  root.lang = 'ru'
  const header = element('header', root)
  element('strong', header, 'Выбери слово')
  const back = element('button', header, 'B · В игру')
  back.addEventListener('click', close)
  const lines = element('div', root)
  lines.className = 'cm-word-explain-lines'
  lines.lang = 'en'
  const status = element('div', root, 'Читаю текст на экране…')
  status.setAttribute('role', 'status')
  const answer = element('div', root)
  answer.hidden = true
  const heading = element('strong', answer)
  const detail = element('div', answer)
  const save = element('button', answer, 'Сохранить в Anki')
  const cursor = element('i', root)
  cursor.className = 'cm-word-explain-cursor'
  cursor.hidden = true
  const resize = new ResizeObserver(changed)
  resize.observe(root)

  let selected
  let request
  let card
  let previous
  let point
  let hovered

  async function explain(button, lookup) {
    if (selected === button && (request || card)) return
    selected?.removeAttribute('aria-pressed')
    selected = button
    button.setAttribute('aria-pressed', 'true')
    answer.hidden = true
    card = null
    status.textContent = 'DeepSeek подбирает значение…'
    const pending = {}
    request = pending
    try {
      const result = await invoke('explain_word_context', { lookup })
      if (!root.isConnected || request !== pending) return
      heading.textContent = `${result.expression} — ${result.meaning}`
      detail.textContent = result.explanation
      card = { expression: result.expression, meaning: result.meaning, sentence: lookup.sentence }
      save.disabled = false
      answer.hidden = false
      status.textContent = ''
    } catch (error) {
      if (root.isConnected && request === pending) status.textContent = String(error)
    } finally {
      if (request === pending) request = null
    }
  }

  save.addEventListener('click', async () => {
    if (!card || save.disabled) return
    const saved = card
    save.disabled = true
    status.textContent = 'Сохраняю в Anki…'
    try {
      await invoke('save_word_context', saved)
      if (root.isConnected && card === saved) status.textContent = 'Сохранено в Anki.'
    } catch (error) {
      if (!root.isConnected || card !== saved) return
      const duplicate = /duplicate/i.test(String(error))
      status.textContent = duplicate ? 'Это значение уже есть в Anki.' : `Anki: ${error}`
      save.disabled = duplicate
    }
  })

  return {
    show(sections) {
      for (const sentence of sections) {
        const row = element('div', lines)
        for (const token of tokensFromSegmenter(sentence, undefined, english)) {
          if (!token.word) {
            row.append(token.text)
            continue
          }
          const button = element('button', row, token.text)
          button.setAttribute('aria-pressed', 'false')
          button.addEventListener(
            'click',
            () => void explain(button, { word: token.text, sentence, offset: token.start })
          )
        }
      }
      status.textContent = lines.querySelector('button') ? '' : 'Текст не найден. Нажми B, чтобы вернуться в игру.'
    },
    trackpad({ position, clicked }) {
      if (position) {
        if (!point) {
          const start = (lines.querySelector('button') ?? back).getBoundingClientRect()
          point = { x: start.x + start.width / 2, y: start.y + start.height / 2 }
        }
        if (previous) {
          point.x += (position[0] - previous[0]) * cursorScale
          point.y -= (position[1] - previous[1]) * cursorScale
        }
        const rect = root.getBoundingClientRect()
        point.x = Math.min(rect.right - 2, Math.max(rect.left + 2, point.x))
        point.y = Math.min(rect.bottom - 2, Math.max(rect.top + 2, point.y))
        cursor.style.left = `${point.x - rect.left}px`
        cursor.style.top = `${point.y - rect.top}px`
        cursor.hidden = false
        const button = document.elementFromPoint(point.x, point.y)?.closest('button')
        hovered?.removeAttribute('data-pointed')
        hovered = root.contains(button) ? button : null
        hovered?.setAttribute('data-pointed', '')
      }
      previous = position
      if (clicked) hovered?.click()
    },
    bounds: () => root.getBoundingClientRect(),
    remove() {
      resize.disconnect()
      root.remove()
      if (docked) host.removeAttribute('data-explaining')
    }
  }
}
