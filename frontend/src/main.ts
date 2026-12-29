import { win } from './window'
import { App } from './App'
import { report } from './dom'
import { bindIcons } from './icons'
import './style.css'
import './workspace.css'
import './settings.css'
import './preview.css'
import './diff.css'
import './ports.css'

window.addEventListener('unhandledrejection', (event) => {
  const err = event.reason
  // Monaco cancels pending editor actions when focus or the model changes.
  if (err?.name === 'Canceled' && err?.message === 'Canceled') return
  report(err)
})
let app: App | undefined
try {
  bindIcons()
  app = new App()
} catch (error) {
  report(error)
} finally {
  // Do not expose a blank window whose status button cannot receive input yet.
  void win.ready(
    () => (app ? app.quit() : win.destroy()),
    (root, file) => app?.revealFile(root, file),
    (ports) => app?.ports.update(ports),
    (session) => app?.selectSession(session),
  )
}
