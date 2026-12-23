import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App.tsx'
import { MascotOverlay } from './components/MascotOverlay.tsx'
import './styles.css'

const isMascot = new URLSearchParams(window.location.search).get('view') === 'mascot'
if (isMascot) {
  document.documentElement.classList.add('mascot-window')
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isMascot ? <MascotOverlay /> : <App />}</StrictMode>,
)
