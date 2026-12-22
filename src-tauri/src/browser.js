// This script runs before the workspace page. Keep the browser's file pickers,
// peer connections and persistent stores out of the workspace API. Native
// request policies and private profiles enforce the underlying restrictions.
;(() => {
  const disable = (target, names) => {
    for (const name of names) {
      if (name in target && Object.getOwnPropertyDescriptor(target, name)?.configurable !== false)
        Object.defineProperty(target, name, { value: undefined, writable: false, configurable: false })
    }
  }
  disable(window, [
    'showOpenFilePicker',
    'showSaveFilePicker',
    'showDirectoryPicker',
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'RTCDataChannel',
    'localStorage',
    'sessionStorage',
    'indexedDB',
    'caches',
    'BroadcastChannel',
    'SharedWorker',
  ])
  disable(navigator, ['storage', 'serviceWorker'])
})()
