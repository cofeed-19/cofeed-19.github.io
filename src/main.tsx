import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { queryClient } from './queryClient'
import { getSiteFeeds } from './services/indexeddbService'
import './styles/globals.css'

function mount() {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
}

// Mount only after the feeds are in the React Query cache, so the first render
// already has them (issue #98). prefetchQuery never rejects; the timeout keeps
// a blocked or hung IndexedDB read from leaving the app unmounted.
Promise.race([
  queryClient.prefetchQuery({ queryKey: ['feeds'], queryFn: getSiteFeeds }),
  new Promise((resolve) => setTimeout(resolve, 2000)),
]).then(mount)
