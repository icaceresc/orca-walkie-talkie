// The overlay's page: the panel runs here (a browser window over other apps) instead of inside
// Orca, so this file gives it the one thing Orca gives a panel, the `orca` object: `orca.plugin`
// (`request` and `on`, the same names, carried over HTTP and Server-Sent Events to the worker),
// and `orca.locale`. It also adds the overlay's own close button and Esc. Plain JavaScript, no
// build step; the page server (src/overlay-server.ts) adds it to the page.
;(() => {
  const base = location.pathname.replace(/[^/]*$/, '')
  const locale = document.documentElement.dataset.locale || navigator.language || 'en'
  const spanish = /^es(?:[-_]|$)/i.test(locale)
  const handlers = new Map()
  let speaking = false

  const dispatch = (event, payload) => {
    for (const handler of handlers.get(event) ?? []) {
      try {
        handler(payload)
      } catch (error) {
        console.error(error)
      }
    }
  }

  async function request(name, input) {
    const res = await fetch(`${base}req/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: input ?? null })
    })
    if (!res.ok) throw new Error(`${name}: ${res.status}`)
    const body = await res.json()
    if (body.error) throw new Error(body.error)
    return body.output
  }

  const on = (event, handler) => {
    const list = handlers.get(event) ?? new Set()
    list.add(handler)
    handlers.set(event, list)
    return { dispose: () => list.delete(handler) }
  }

  globalThis.orca = { locale, plugin: { request: (name, input) => request(name, input), on } }

  // Everything the worker posts to panels, under the same names.
  const source = new EventSource(`${base}events`)
  for (const event of ['state', 'focus', 'listening', 'cancelled', 'decided', 'level', 'partial', 'phase']) {
    source.addEventListener(event, (e) => {
      const payload = JSON.parse(e.data)
      if (event === 'state') speaking = Boolean(payload && payload.speaking)
      dispatch(event, payload)
    })
  }

  const close = () => void request('overlay.close').catch(() => {})
  // Esc closes the overlay, except while something is being read: there it silences it (the panel's own key).
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape' || e.repeat || speaking) return
      e.preventDefault()
      e.stopImmediatePropagation()
      close()
    },
    true
  )

  document.addEventListener('DOMContentLoaded', () => {
    const button = document.createElement('button')
    button.id = 'overlay-close'
    button.type = 'button'
    button.textContent = spanish ? 'Cerrar · F13' : 'Close · F13'
    button.title = spanish ? 'Cierra la capa y vuelve a lo que estabas haciendo (Esc, F13 o el panel táctil)' : 'Closes the overlay and goes back to what you were doing (Esc, F13 or the touchpad)'
    button.addEventListener('click', close)
    document.querySelector('main')?.append(button)
  })
})()
