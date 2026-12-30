export const self = { postMessage() {}, onmessage: null }
export const atob = (s) => { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; let o = '', v = 0, n = 0; for (const c of s) { const i = A.indexOf(c); if (i < 0) break; v = v << 6 | i; n += 6; if (n >= 8) { n -= 8; o += String.fromCharCode(v >> n & 255) } } return o }
