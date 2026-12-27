BEGIN;

CREATE TYPE "SiteReorderPointMode" AS ENUM ('INHERIT', 'OVERRIDE');

-- Existing zeroes and positive thresholds retain their original, unconfirmed intent.
ALTER TABLE "inventory_levels"
  ADD COLUMN "reorderPointMode" "SiteReorderPointMode",
  ADD COLUMN "reorderPointRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "inventory_levels" ALTER COLUMN "reorderPointMode" SET DEFAULT 'INHERIT';

CREATE TABLE "site_reorder_point_changes" (
  "id" TEXT PRIMARY KEY,
  "organizationId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "levelId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "previousRevision" INTEGER NOT NULL,
  "newRevision" INTEGER NOT NULL,
  "previousMode" "SiteReorderPointMode",
  "newMode" "SiteReorderPointMode" NOT NULL,
  "previousPoint" DECIMAL(12,3) NOT NULL,
  "newPoint" DECIMAL(12,3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "site_reorder_point_changes_organizationId_actorId_fkey" FOREIGN KEY ("organizationId", "actorId")
    REFERENCES "users" ("organizationId", "id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "site_reorder_point_changes_levelId_fkey" FOREIGN KEY ("levelId")
    REFERENCES "inventory_levels" ("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "site_reorder_change_revision_check" CHECK ("previousRevision" >= 0 AND "newRevision" = "previousRevision" + 1),
  CONSTRAINT "site_reorder_change_threshold_check" CHECK ("newPoint" >= 0 AND ("newMode" = 'OVERRIDE' OR "newPoint" = 0))
);
CREATE UNIQUE INDEX "site_reorder_change_request_key" ON "site_reorder_point_changes" ("organizationId", "requestId");
CREATE UNIQUE INDEX "site_reorder_change_revision_key" ON "site_reorder_point_changes" ("levelId", "newRevision");

-- Keep policy history tenant-bound even for a direct SQL writer.
CREATE FUNCTION preserve_site_reorder_point_history() RETURNS trigger AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Site threshold history is immutable' USING ERRCODE = '23514';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM inventory_levels lvl
    JOIN items i ON i.id = lvl."itemId"
    JOIN locations s ON s.id = lvl."locationId"
    WHERE lvl.id = NEW."levelId" AND i."organizationId" = NEW."organizationId"
      AND s."organizationId" = NEW."organizationId" AND lvl."reorderPointRevision" = NEW."newRevision"
      AND lvl."reorderPointMode" = NEW."newMode" AND lvl."reorderPoint" = NEW."newPoint"
  ) THEN
    RAISE EXCEPTION 'Site threshold history must match the saved tenant policy' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "site_reorder_change_preserve_history" BEFORE INSERT OR UPDATE OR DELETE ON "site_reorder_point_changes"
FOR EACH ROW EXECUTE FUNCTION preserve_site_reorder_point_history();
COMMIT;
