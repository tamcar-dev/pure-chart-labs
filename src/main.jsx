import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import './style.css'

window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  window.dispatchEvent(new CustomEvent('pwa:installable', { detail: event }))
})
window.addEventListener('appinstalled', () => window.dispatchEvent(new Event('pwa:installed')))

if ('serviceWorker' in navigator) {
  window.addEventListener('load', async () => {
    try {
      const registration = await navigator.serviceWorker.register('/sw.js')
      const announceUpdate = () => window.dispatchEvent(new Event('pwa:update-ready'))
      if (registration.waiting) announceUpdate()
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing
        if (!worker) return
        worker.addEventListener('statechange', () => {
          if (worker.state === 'installed' && navigator.serviceWorker.controller) announceUpdate()
        })
      })
    } catch (error) { console.warn('Service worker registration failed', error) }
  })
}
createRoot(document.getElementById('root')).render(<App />)
