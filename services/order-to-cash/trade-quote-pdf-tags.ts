import type { jsPDF } from "jspdf"

type PdfObject = { objId: number, content: string }
type Tag = "Document" | "H1" | "P" | "Table" | "TR" | "TH" | "TD"
type Element = { tag: Tag, children: Element[], page?: number, mcid?: number, text?: string }

// jsPDF exposes page/catalog hooks, but does not declare its PDF object writer.
// Reserve objects after page IDs have been assigned. No customer text is ever
// interpolated into PDF syntax. ActualText uses a UTF-16BE hex string.
export function quotationTags(doc: jsPDF) {
  const api = doc.internal as typeof doc.internal & {
    write(value: string): void
    newAdditionalObject(): PdfObject
  }
  ;(doc as jsPDF & { __private__: { setPdfVersion(v: string): void } }).__private__.setPdfVersion("1.7")
  const root: Element = { tag: "Document", children: [] }
  const pages = new Map<number, Element[]>()
  function child(tag: Tag, parent = root) {
    const node: Element = { tag, children: [] }
    parent.children.push(node)
    return node
  }
  function begin(tag: "H1" | "P" | "TH" | "TD", parent = root, text?: string) {
    const node = child(tag, parent)
    const page = doc.getCurrentPageInfo().pageNumber
    const entries = pages.get(page) ?? []
    pages.set(page, entries)
    node.page = page
    node.mcid = entries.length
    node.text = text
    entries.push(node)
    api.write(`/${tag} <</MCID ${node.mcid}>> BDC`)
  }
  const artifact = () => api.write("/Artifact BMC")
  const end = () => api.write("EMC")
  const ids = new Map<number, number>()
  let catalog = "", written = false
  api.events.subscribe("putPage", ({ pageNumber, objId }) => {
    ids.set(pageNumber, objId)
    api.write(`/StructParents ${pageNumber - 1} /Tabs /S`)
  })
  api.events.subscribe("postPutPages", () => {
    const tree = api.newAdditionalObject(), parents = api.newAdditionalObject()
    const refs = new Map<Element, string>()
    function serialize(element: Element, parent: number): string {
      const obj = api.newAdditionalObject()
      const ref = `${obj.objId} 0 R`
      refs.set(element, ref)
      const children = element.page === undefined
        ? `/K [${element.children.map(c => serialize(c, obj.objId)).join(" ")}]`
        : `/Pg ${ids.get(element.page)} 0 R /K ${element.mcid}`
      const scope = element.tag === "TH" ? "/A <</O /Table /Scope /Column>>" : ""
      const actual = element.text ? "/ActualText <FEFF" + Buffer.from(element.text, "utf16le").swap16().toString("hex") + ">" : ""
      obj.content = `<</Type /StructElem /S /${element.tag} /P ${parent} 0 R ${children} ${scope} ${actual}>>`
      return ref
    }
    tree.content = `<</Type /StructTreeRoot /K [${serialize(root, tree.objId)}] /ParentTree ${parents.objId} 0 R /ParentTreeNextKey ${ids.size}>>`
    const nums = Array.from(ids.keys(), page => {
      const nodes = pages.get(page) ?? []
      return `${page - 1} [${nodes.map(node => refs.get(node)).join(" ")}]`
    })
    parents.content = `<</Nums [${nums.join(" ")}]>>`
    catalog = `/MarkInfo <</Marked true>> /StructTreeRoot ${tree.objId} 0 R`
  })
  api.events.subscribe("putCatalog", () => {
    if (!catalog) return
    api.write(catalog)
    written = true
  })
  return {
    child, begin, artifact, end,
    output() {
      const bytes = doc.output("arraybuffer")
      // jsPDF catches exceptions thrown by subscribers. Fail closed on missing tags.
      if (!bytes || !written || pages.size !== ids.size) throw new Error("Incomplete quotation structure")
      return new Uint8Array(bytes)
    },
  }
}
