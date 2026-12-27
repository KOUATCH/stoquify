const MAX_INPUT_BYTES = 5 * 1024 * 1024
const MAX_PAGES = 10
const MAX_ITEMS = 3_000
const MAX_CHARACTERS = 32_000
const MIN_COLUMN_GAP = 12
const ROW_TOLERANCE = 1

// PDF.js warnings are irrelevant to the calling service and may contain PDF data.
console.log = console.info = console.warn = console.error = () => {}

function rowsOnPage(items, pageNumber) {
  const points = []
  for (const item of items) {
    const text = item.str?.trim()
    if (!text) continue
    const [horizontal, skewX, skewY, vertical, x, y] = item.transform
    if (skewX || skewY || horizontal <= 0 || vertical <= 0 || !Number.isFinite(x) || !Number.isFinite(y)) continue
    points.push({ text, x, y, width: item.width })
  }
  points.sort((a, b) => b.y - a.y || a.x - b.x)

  const rows = []
  let row = []
  let rowY = 0
  for (const point of points) {
    if (row.length && Math.abs(rowY - point.y) > ROW_TOLERANCE) {
      rows.push(row)
      row = []
    }
    if (!row.length) rowY = point.y
    row.push(point)
  }
  if (row.length) rows.push(row)

  return rows.map(points => {
    const columns = []
    let right = -Infinity
    for (const { text, x, width } of points.sort((a, b) => a.x - b.x)) {
      const gap = x - right
      if (gap > MIN_COLUMN_GAP) columns.push(text)
      else columns[columns.length - 1] += `${gap > 0.5 ? " " : ""}${text}`
      right = x + width
    }
    return { page: pageNumber, columns }
  })
}

async function extract() {
  const chunks = []
  let length = 0
  for await (const chunk of process.stdin) {
    length += chunk.length
    if (length > MAX_INPUT_BYTES) return { status: "DOCUMENT_LIMIT_EXCEEDED" }
    chunks.push(chunk)
  }
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const task = getDocument({
    data: new Uint8Array(Buffer.concat(chunks, length)),
    disableFontFace: true,
    enableXfa: false,
    isEvalSupported: false,
    stopAtErrors: true,
    useSystemFonts: false,
    useWasm: false,
    useWorkerFetch: false,
  })
  try {
    const document = await task.promise
    if (document.numPages > MAX_PAGES) return { status: "DOCUMENT_LIMIT_EXCEEDED" }
    const rows = []
    let count = 0
    let textLength = 0
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      const page = await document.getPage(pageNumber)
      const items = []
      const reader = page.streamTextContent().getReader()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          count += value.items.length
          for (const item of value.items) textLength += item.str?.length ?? 0
          if (count > MAX_ITEMS || textLength > MAX_CHARACTERS) return { status: "DOCUMENT_LIMIT_EXCEEDED" }
          items.push(...value.items)
        }
      } finally {
        await reader.cancel()
        reader.releaseLock()
      }
      rows.push(...rowsOnPage(items, pageNumber))
    }
    return { status: "OK", rows }
  } catch (error) {
    if (["InvalidPDFException", "PasswordException", "FormatError"].includes(error?.name)) {
      return { status: "PDF_UNREADABLE" }
    }
    throw error
  } finally {
    await task.destroy()
  }
}

try {
  process.stdout.write(JSON.stringify(await extract()))
} catch {
  process.exitCode = 1
}
