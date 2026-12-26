// The portable checker lives outside the application. Node's NODE_PATH lookup
// can pick up unrelated packages in a parent directory before the intended ones.
const path = require("node:path")
const root = process.env.STOQUIFY_SITE_SOURCE || path.resolve(__dirname, "..")
if (!path.isAbsolute(root)) throw new Error("The site tools require an absolute checkout path")
const modules = path.join(root, "node_modules")

module.exports = {
  get z() { return require(path.join(modules, "zod")).z },
  get Client() { return require(path.join(modules, "pg")).Client },
  get Decimal() { return require(path.join(modules, "@prisma/client")).Prisma.Decimal },
}
