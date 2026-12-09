/**
 * Browser entry point: mounts the App into #root.
 *
 * Example (index.html):
 *   <div id="root"></div>
 *   <script type="module" src="/src/main.tsx"></script>
 */
import { createRoot } from 'react-dom/client'
import App from './App.jsx'
import './styles.css'

const root = document.getElementById('root')
if (!root) {
  throw new Error('index.html has no #root element')
}
createRoot(root).render(<App />)
