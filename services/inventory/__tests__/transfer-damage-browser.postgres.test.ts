import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/prisma/db";
import { hashPassword } from "@/lib/password";

import { transferDamageFixture } from "./transfer-damage.fixture";

const setup = process.env.RUN_TRANSFER_DAMAGE_BROWSER === "1" ? it : it.skip;
setup(
  "prepares a dispatched transfer and independent inspection roles for authenticated review",
  async () => {
    const manifest = path.resolve(process.env.TRANSFER_DAMAGE_BROWSER_MANIFEST!);
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
    expect(path.basename(manifest)).toMatch(
      /^stoquify-damage-[a-f0-9-]+\.json$/,
    );
    const url = new URL(process.env.DATABASE_URL!);
    const name = process.env.TRANSFER_DAMAGE_TEST_DATABASE!;
    expect(name).toMatch(/^stoquify_transfer_damage_test_[a-f0-9]{8}$/);
    expect([process.env.NODE_ENV,url.hostname,url.pathname,url.port,url.searchParams.get("schema") || "public"]).toEqual(["test","127.0.0.1","/"+name,process.env.TRANSFER_DAMAGE_TEST_PORT,"public"]);
    expect(await db.$queryRaw`SELECT current_database() AS name,inet_server_port() AS port,current_schema() AS schema`).toEqual([{name,port:Number(url.port),schema:"public"}]);
    const f = await transferDamageFixture();
    async function account(id: string) {
      const password = randomUUID() + "aA9!";
      const hash = await hashPassword(password);
      const user = await db.user.update({
        where: { id, organizationId: f.organizationId },
        data: { password: hash },
        select: { email: true },
      });
      await db.account.create({
        data: {
          userId: id,
          accountId: id,
          providerId: "credential",
          password: hash,
        },
      });
      return { email: user.email, password };
    }
    await writeFile(
      manifest,
      JSON.stringify({
        organizationId: f.organizationId,
        source: f.source,
        destination: f.destination,
        itemId: f.itemId,
        periodId: f.periodId,
        transferId: f.transfer.id,
        releasable: f.releasable,
        discardable: f.discardable,
        sound: f.sound,
        receiver: await account(f.receiverId),
        manager: await account(f.managerId),
        finance: await account(f.financeId),
        observer: await account(f.deniedId),
      }),
      { flag: "wx", mode: 0o600 },
    );
  },
  180_000,
);
afterAll(async () => {
  await db.$disconnect();
});
