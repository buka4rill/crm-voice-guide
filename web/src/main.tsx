import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import LogsApp from './logs/LogsApp.tsx'

// /logs is the password-protected conversation log viewer; everything else is the demo.
const isLogs = window.location.pathname.replace(/\/+$/, '') === '/logs'

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isLogs ? <LogsApp /> : <App />}</StrictMode>,
)
