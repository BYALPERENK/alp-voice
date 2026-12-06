// Saniyelik ortak saat (geri sayım ve görüşme süresi için).
export const clock = $state({ now: Date.now() })
setInterval(() => (clock.now = Date.now()), 1000)
