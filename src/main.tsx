import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { queryClient } from './queryClient'
import { getSiteFeeds } from './services/indexeddbService'
import './styles/globals.css'

// Mount only after the feeds are in the React Query cache, so the first
// render already has them (issue #98). prefetchQuery never rejects.
queryClient.prefetchQuery({ queryKey: ['feeds'], queryFn: getSiteFeeds }).then(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
