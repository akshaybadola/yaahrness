/**
 * Browser entry point: mounts the App into #root.
 *
 * Example (index.html):
 *   <div id="root"></div>
 *   <script type="module" src="/src/main.jsx"></script>
 */
import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import './styles.css'

createRoot(document.getElementById('root')).render(<App />)
