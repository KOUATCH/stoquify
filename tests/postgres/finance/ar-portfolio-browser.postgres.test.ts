import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { db } from "@/prisma/db"
import { hashPassword } from "@/lib/password"
import { arPortfolioFixture } from "./ar-portfolio-aging.fixture"

const seed = process.env.RUN_AR_PORTFOLIO_BROWSER === "1" ? it : it.skip
seed("seeds an isolated signed-in receivables portfolio and foreign collector", async () => {
  const target = new URL(process.env.DATABASE_URL!)
  const name = process.env.AR_PORTFOLIO_TEST_DATABASE!
  expect(process.env.NODE_ENV).toBe("test")
  expect(name).toMatch(/^stoquify_(transfer_test_m02c|ar_test_m11)_[a-f0-9]+$/)
  expect([target.hostname, target.pathname, target.port, target.searchParams.get("schema") ?? "public"])
    .toEqual(["127.0.0.1", "/" + name, process.env.AR_PORTFOLIO_TEST_PORT, "public"])
  expect(await db.$queryRaw`SELECT current_database() AS name, inet_server_port() AS port, current_schema() AS schema`)
    .toEqual([{ name, port: Number(target.port), schema: "public" }])
  const manifest = path.resolve(process.env.AR_PORTFOLIO_BROWSER_MANIFEST!)
  expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()))
  expect(path.basename(manifest)).toMatch(/^stoquify-ar-browser-[a-f0-9-]+\.json$/)

  const fixture = await arPortfolioFixture()
  async function collector(organizationId: string) {
    const email = randomUUID() + "@example.invalid"
    const password = randomUUID() + "Aa9!"
    const hash = await hashPassword(password)
    const user = await db.user.create({ data: {
      organizationId, email, password: hash, firstName: "Test", lastName: "Collector", isActive: true,
      isVerified: true, emailVerified: true, mfaBackupCodes: [],
      roles: { create: { organizationId, code: "ar-collector", nameEn: "AR collector",
        permissions: ["dashboard.read", "finance.receivables.read"] } },
    } })
    await db.account.create({ data: { userId: user.id, accountId: user.id, providerId: "credential", password: hash } })
    return { email, password }
  }
  const other = await db.organization.create({ data: { name: "Separate AR fixture", slug: randomUUID(), currency: "XAF", timezone: "Africa/Douala" } })
  await writeFile(manifest, JSON.stringify({
    ...fixture, collector: await collector(fixture.organizationId), foreignCollector: await collector(other.id), foreignOrgId: other.id,
  }), { flag: "wx", mode: 0o600 })
}, 180_000)

afterAll(() => db.$disconnect())
