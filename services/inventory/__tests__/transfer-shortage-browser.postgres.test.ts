import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { db } from "@/prisma/db";
import { hashPassword } from "@/lib/password";
import { assertTransferCustodyPostgresFixture } from "./transfer-custody-postgres.fixture";
import { transferShortageFixture } from "./transfer-shortage.fixture";

const setup = process.env.RUN_TRANSFER_SHORTAGE_BROWSER === "1" ? it : it.skip;
setup(
  "prepares two missing-unit transfers for authenticated review",
  async () => {
    const manifest = path.resolve(process.env.TRANSFER_BROWSER_MANIFEST!);
    expect(path.dirname(manifest)).toBe(path.resolve(tmpdir()));
    expect(path.basename(manifest)).toMatch(
      /^stoquify-transfer-[a-f0-9-]+\.json$/,
    );
    expect(process.env.TRANSFER_CUSTODY_TEST_DATABASE).toMatch(
      /^stoquify_transfer_test_m02c_[a-f0-9]+$/,
    );
    await assertTransferCustodyPostgresFixture();
    const f = await transferShortageFixture();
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
        missing: f.missing,
        found: f.found,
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
