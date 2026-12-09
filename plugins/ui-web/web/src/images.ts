/**
 * Image helpers for attachments.
 *
 * Example:
 *   const url = await fileToDataUrl(fileInput.files[0])   // "data:image/jpeg;base64,..." (max 1568 px)
 */

/** Maximum number of images per message. */
export const MAX_IMAGES = 4

/**
 * Downscale (long edge <= max) and re-encode as JPEG so messages stay small.
 *
 * @param file  an image file
 * @param max  longest edge in pixels
 * @param quality  JPEG quality 0..1
 * @returns data URL
 */
export async function fileToDataUrl(file: File, max = 1568, quality = 0.85): Promise<string> {
  const bmp = await createImageBitmap(file)
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bmp.width * scale))
  canvas.height = Math.max(1, Math.round(bmp.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    bmp.close()
    throw new Error('no 2D canvas')
  }
  ctx.fillStyle = '#fff' // flatten transparency
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close()
  return canvas.toDataURL('image/jpeg', quality)
}
