import { mount } from 'svelte'
import './app.css'
import App from './App.svelte'

const app = mount(App, {
  target: document.getElementById('app')!,
})

// Otomatik testler için durum okuma kancası (yalnızca geliştirmede; sürüm derlemesinden çıkarılır).
if (import.meta.env.DEV) void import('./lib/dev/e2e-hook.svelte').then((m) => m.install())

export default app
