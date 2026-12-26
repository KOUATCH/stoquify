// Opt-in Node preload for one Phase 8 loopback run. No application imports.
const { channel } = require("node:diagnostics_channel")
const fs = require("node:fs")
const path = require("node:path")
const { performance } = require("node:perf_hooks")

function target(env) {
  const dir = env.COMMERCIAL_AGENT_RUN_DIR
  if (!dir || !path.isAbsolute(dir) || !["development", "production"].includes(env.NODE_ENV) ||
      env.RUN_COMMERCIAL_AGENT_POSTGRES !== "1" || env.HOSTNAME !== "127.0.0.1" || env.PORT !== "38487") return
  const id = /^phase[89]-(f00[89][0-9a-f]{4,28})$/.exec(path.basename(dir))?.[1]
  if (!id) return
  const expected = path.resolve(__dirname, "../../.next/agent-changes-proof/commercial-agents-verification", "phase" + id[3] + "-" + id)
  const name = "stoquify_commercial_agent_test_" + id
  if (path.relative(expected, dir) || env.COMMERCIAL_AGENT_TEST_DATABASE !== name ||
      env.DATABASE_URL !== env.DIRECT_URL || (env.SHADOW_DATABASE_URL && env.SHADOW_DATABASE_URL !== env.DATABASE_URL)) return
  let url
  try { url = new URL(env.DATABASE_URL) } catch { return }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== "127.0.0.1" || !url.port ||
      url.username !== "stoquify_test" || url.pathname !== "/" + name || url.search !== "?schema=public" || url.hash) return
  // Refuse directory junctions and links. Open the new file exclusively once.
  if (path.relative(expected, fs.realpathSync.native(expected))) return
  return path.join(expected, "server-requests.jsonl")
}

function route(url) {
  const pathname = url.split(/[?#]/, 1)[0]
  if (/^\/(en|fr)\/dashboard\/commercial-agents\/finance\/?$/.test(pathname)) return "finance"
  if (/^\/(en|fr)\/dashboard\/commercial-agents\/?$/.test(pathname)) return "operations"
  if (pathname.startsWith("/api/auth/")) return "auth"
  if (pathname.startsWith("/api/")) return "api"
  if (pathname.startsWith("/_next/")) return "next"
  return "other"
}

function kind(headers) {
  if (headers["next-action"] !== undefined) return "action"
  const prefetch = headers["next-router-prefetch"] !== undefined ||
    headers.purpose === "prefetch" || headers["sec-purpose"] === "prefetch"
  if (headers.rsc === "1") return prefetch ? "rsc-prefetch" : "rsc"
  if (prefetch) return "prefetch"
  return headers["sec-fetch-dest"] === "document" ? "document" : "other"
}

// Resolve only allowlisted exports from this build. Never persist an action
// identifier, a header, or a source path. Unknown actions must stay unclassified.
function interruptedAction(manifest, key) {
  if (typeof key !== "string" || !Object.hasOwn(manifest, key)) return "unclassified"
  const { exportedName, filename } = manifest[key]
  if (!filename?.replaceAll("\\", "/").includes("/actions/commercial-agents/")) return "unclassified"
  return ["loadAgentFinanceControl", "loadCommercialAgentFinanceWorkspace", "loadCommercialAgentWorkspace",
    "loadCommercialAgentArchive", "loadCommercialAgentRegister", "loadCommercialAgentExceptions",
    "listCommercialAgentReversals", "listCommercialAgentChanges", "listCommercialAgentShortages",
    "submitCommercialAgentSettlement"].includes(exportedName) ? exportedName : "unclassified"
}

function observe(write, manifest = {}) {
  let sequence = 0
  return ({ request, response, socket }) => {
    if (socket.localPort !== 38487 || socket.localAddress !== "127.0.0.1" || socket.remoteAddress !== "127.0.0.1") return
    const started = performance.now()
    const method = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"].includes(request.method)
      ? request.method : "OTHER"
    const info = { id: ++sequence, method, route: route(request.url), kind: kind(request.headers) }
    // A 200 default before headers are sent is not a response. A completed
    // response says nothing about whether the client received or applied it.
    function emit(event, reason) {
      if (event === "aborted" && info.kind === "action") {
        info.interruptedAction = interruptedAction(manifest, request.headers["next-action"])
      }
      write({ ...info, atUtc: new Date().toISOString(), event, reason,
        status: response.headersSent ? response.statusCode : null,
        complete: request.complete, writableFinished: response.writableFinished,
        elapsedMs: Math.round(performance.now() - started) })
    }
    function terminal(reason) {
      request.off("aborted", aborted)
      response.off("finish", finish)
      response.off("close", close)
      emit(reason === "request-aborted" || !response.writableFinished ? "aborted" : "finish", reason)
    }
    const aborted = () => terminal("request-aborted")
    const finish = () => terminal("response-finish")
    const close = () => terminal("response-close")
    request.once("aborted", aborted)
    response.once("finish", finish)
    response.once("close", close)
    emit("start", "request-start")
  }
}

function install() {
  const output = target(process.env)
  if (!output) return
  const dist = path.basename(path.dirname(output)).startsWith("phase9-") ? ".next-phase9-pilot" : ".next-phase8-pilot"
  const manifest = process.env.NODE_ENV === "production"
    ? JSON.parse(fs.readFileSync(path.resolve(path.dirname(process.argv[1]), dist, "server/server-reference-manifest.json"), "utf8")).node
    : {}
  const fd = fs.openSync(output, "wx", 0o600)
  const requests = channel("http.server.request.start")
  const record = observe(row => {
    try {
      fs.writeSync(fd, JSON.stringify(row) + "\n")
    } catch {
      requests.unsubscribe(record)
      console.error("Site request evidence incomplete")
    }
  }, manifest)
  requests.subscribe(record)
  process.once("exit", () => fs.closeSync(fd))
}

if (module.isPreloading) {
  try { install() } catch { console.error("Site request probe unavailable") }
}

module.exports = { target, observe }
