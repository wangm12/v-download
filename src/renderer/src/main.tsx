import React, { lazy, Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import { ErrorBoundary } from './components/ErrorBoundary'
import './i18n'
import './styles/globals.css'

function syncThemeFromStorage(): void {
  try {
    const pref = localStorage.getItem('v-download:ui:theme-preference')
    const resolved =
      pref === 'dark'
        ? 'dark'
        : pref === 'light'
          ? 'light'
          : window.matchMedia('(prefers-color-scheme: dark)').matches
            ? 'dark'
            : 'light'
    document.documentElement.dataset.theme = resolved
    document.documentElement.style.colorScheme = resolved
    const nativeSource =
      pref === 'dark' ? 'dark' : pref === 'light' ? 'light' : ('system' as const)
    void window.api?.setNativeThemeSource?.(nativeSource)
  } catch {
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.style.colorScheme = 'dark'
    void window.api?.setNativeThemeSource?.('dark')
  }
}

syncThemeFromStorage()

const WindowView = window.location.hash === '#/compact'
  ? lazy(() => import('./components/CompactView').then(({ CompactView }) => ({ default: CompactView })))
  : lazy(() => import('./App'))

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <Suspense fallback={null}><WindowView /></Suspense>
    </ErrorBoundary>
  </React.StrictMode>
)
