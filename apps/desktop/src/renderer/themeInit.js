try {
  const choice = localStorage.getItem('gogoagent.theme.v1')
  document.documentElement.dataset.theme = choice === 'light' || (choice === 'system' && matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark'
} catch {
  document.documentElement.dataset.theme = 'dark'
}
