export const MAX_IMAGES = 4

// Downscale (long edge <= max) and re-encode as JPEG so chats stay small enough for localStorage.
export async function fileToDataUrl(file, max = 1568, quality = 0.85) {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bmp.width * scale))
  canvas.height = Math.max(1, Math.round(bmp.height * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#fff' // flatten transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close?.()
  return canvas.toDataURL('image/jpeg', quality)
}
