// Read only the isolated acceptance copy. Never fall back to the application's database URL.
const { createHash } = require("node:crypto")
const { isDeepStrictEqual } = require("node:util")
const { Client, Decimal: PrismaDecimal } = require("./commercial-agent-site-dependencies.cjs")
const Decimal = PrismaDecimal.clone({ precision: 42 })
const { readFinance } = require("./commercial-agent-site-finance.cjs")

const databaseName = /^stoquify_commercial_agent_test_[0-9a-f]{8,32}$/
const eq = (value, amount) => value != null && amount != null && new Decimal(value).eq(amount)
const sum = (rows, key) => rows.reduce((total, row) => total.plus(row[key]), new Decimal(0))
const trace = row => [row.batch || "", row.expiry || "", row.serial || ""]
const fingerprint = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")

async function inTestSnapshot(database, read) {
  if (!databaseName.test(database) || database !== process.env.COMMERCIAL_AGENT_TEST_DATABASE ||
      !process.env.PGPASSWORD) throw new Error("Unavailable acceptance copy")
  const client = new Client({
    host: "127.0.0.1", port: 55485, user: "stoquify_test", database, password: process.env.PGPASSWORD,
    ssl: false, connectionTimeoutMillis: 5000, statement_timeout: 15000, application_name: "stoquify_site_acceptance",
    options: "-c default_transaction_read_only=on -c search_path=pg_catalog,public -c timezone=UTC",
  })
  try {
    await client.connect()
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    const target = await client.query(`SELECT 1 WHERE current_database()=$1 AND current_user='stoquify_test'
      AND host(inet_server_addr())='127.0.0.1' AND inet_server_port()=55485
      AND current_setting('transaction_read_only')='on' AND current_setting('transaction_isolation')='repeatable read'`, [database])
    if (target.rowCount !== 1) throw new Error("Unexpected acceptance copy")
    return await read(client)
  } finally {
    // Disconnect also rolls back on a failed statement or connection loss.
    await client.end()
  }
}

function verifyLines(rows, plan, record, s, blockers) {
  const requested = new Map()
  const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: plan.scope.timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  for (const slip of record.dispatches) for (const line of slip.lines) {
    requested.set(JSON.stringify([slip.reference, ...trace(line)]), { line, day: localDate.format(Date.parse(slip.issuedAtUtc)) })
  }
  for (const row of rows) {
    const key = JSON.stringify([row.reference, ...trace(row)])
    const expected = requested.get(key)
    requested.delete(key)
    if (!expected || expected.day !== row.day || !row.valid || row.issuer !== plan.staff.issuer ||
        row.warehouse !== s.warehouse || row.item !== s.item || row.agent !== s.agent ||
        row.currency !== s.currency || row.sku !== plan.scope.sku || !eq(row.price, plan.scope.unitPrice) ||
        !["issued", "sold", "saleable", "quarantined"].every(k => eq(row[k], expected.line[k]))) {
      blockers.add("dispatchTrace")
    }
    if (!row.inWindow || Date.parse(row.recorded) > Date.parse(record.handoverAtUtc)) blockers.add("dispatchWindow")
    if ((row.unit || row.base || "EA") !== record.baseUnit || (row.conversion && !eq(row.conversion, 1))) blockers.add("stockUnit")
    if (!eq(new Decimal(row.sold).mul(row.price).toDecimalPlaces(2, Decimal.ROUND_HALF_UP), row.amount)) blockers.add("linePrice")
    if (row.serial && !row.serialValid) blockers.add("serialLocation")
  }
  if (requested.size || !rows.length) blockers.add("dispatchTrace")
}

function verifyStock(rows, movements, levels, record, r, s, blockers) {
  // Top-ups can share one settlement movement for the same physical identity.
  const expected = new Map()
  function add(ref, location, type, row, quantity) {
    const key = JSON.stringify([ref, location, type, ...trace(row)])
    const remaining = (expected.get(key) || new Decimal(0)).plus(quantity)
    if (remaining.isZero()) expected.delete(key)
    else expected.set(key, remaining)
  }
  for (const row of rows) {
    add(row.dispatch, s.warehouse, "TRANSFER_OUT", row, new Decimal(row.issued).negated())
    add(row.dispatch, s.custody, "TRANSFER_IN", row, row.issued)
    add(s.id, s.custody, "SALE", row, new Decimal(row.sold).negated())
    add(s.id, s.custody, "TRANSFER_OUT", row, new Decimal(row.saleable).plus(row.quarantined).negated())
    add(s.id, s.point, "TRANSFER_IN", row, row.saleable)
    add(s.id, s.quarantine, "TRANSFER_IN", row, row.quarantined)
  }
  for (const m of movements) {
    if (m.reversed || m.item !== s.item || m.serialCount > 1 || !expected.has(JSON.stringify([m.ref, m.location, m.type, ...trace(m)]))) {
      blockers.add("stockEvents")
    }
    add(m.ref, m.location, m.type, m, new Decimal(m.units).negated())
  }
  if (expected.size) blockers.add("stockEvents")
  const cost = (site, type) => sum(movements.filter(m => m.location === site && m.type === type), "cost")
  if (!cost(s.warehouse, "TRANSFER_OUT").eq(r.issuedValue) || !cost(s.custody, "TRANSFER_IN").eq(r.issuedValue) ||
      !cost(s.custody, "SALE").eq(r.costOfSales) || !cost(s.point, "TRANSFER_IN").eq(r.saleableValue) ||
      !cost(s.quarantine, "TRANSFER_IN").eq(r.quarantinedValue) ||
      !cost(s.custody, "TRANSFER_OUT").eq(new Decimal(r.saleableValue).plus(r.quarantinedValue))) blockers.add("stockCost")
  for (const [site, count] of [[s.warehouse, "warehouseClose"], [s.point, "saleableClose"], [s.quarantine, "quarantineClose"], [s.custody, null]]) {
    const level = levels.find(l => l.site === site)
    const quantity = count ? sum(record.counts, count) : 0
    if (!eq(level?.onHand ?? 0, quantity) || !eq(level?.available ?? 0, [s.custody, s.quarantine].includes(site) ? 0 : quantity) ||
        (site === s.custody && (!level || !eq(level.value, 0)))) blockers.add("stockBalance")
  }
}

// Rebuild the native v1 close from session and count data. This isolated
// CLI uses the sorted JSON key order of hashBusinessPayload at both levels.
function verifyShiftProof(org, s, close, evidence) {
  if (evidence.length !== 1 || !close?.valid || !s.closedAt || !eq(s.variance,0)) return false
  const e = evidence[0]
  if (!e.valid || e.actorId !== s.operator || e.auditor !== s.operator ||
      e.locationId !== s.point || e.registerId !== s.terminalId || e.occurredAt !== s.closedAt) return false
  const sorted = obj => Object.fromEntries(Object.keys(obj).sort().map(key => [key, obj[key]]))
  const command = { evidenceVersion: 1, organizationId: org, sessionId: s.session, actorId: s.operator,
    countedBalance: s.drawerClose, explanation: s.notes }
  const counted = { closedAt: s.closedAt, countedBalance: s.drawerClose, variance: "0.00",
    varianceDirection: "BALANCED", explanation: s.notes, cashDrawerId: close.drawer, closingTransactionId: close.id }
  const payload = { ...command, ...counted, sessionNumber: s.shift, terminalId: s.terminalId, locationId: s.point,
    authorityMode: "SELF", openedAt: s.openedAt, currency: s.currency, openingBalance: s.drawerOpen,
    expectedBalance: s.expected, totals: sorted(s.totals) }
  return isDeepStrictEqual(e.payload,payload) && e.payloadHash === fingerprint(sorted(payload)) &&
    e.documentHash === fingerprint(sorted(command)) && isDeepStrictEqual(e.changes, {
      before: { status: "ACTIVE", expectedBalance: s.expected },
      after: { ...counted, status: "CLOSED", businessEventId: e.id, evidenceHash: e.payloadHash },
    })
}

// The controlled cutover posts one journal per execution, not per item.
// Follow its stock receipt to the exact opening before admitting an issue.
async function readOpening(client, scope, item, warehouse, openedAt) {
  const { rows } = await client.query(`
    WITH cutoff AS (SELECT LEAST($4::timestamptz,$5::timestamptz) AT TIME ZONE 'UTC' AS deadline)
    SELECT m.id AS movement,m.quantity,m."totalCost",op.id AS operation,op."receiptHash",
      e.id AS execution,e."revisionId",e."approvedById",e."approvedAt",e."appliedAt",
      e."manifestDigest",e."reconciliationHash",j.id AS journal,b.id AS batch,
      m.quantity>0 AND m."effectiveAt"=j."entryDate" AND m."effectiveAt"<=deadline AND m."recordedAt"<=deadline
      AND m."reversalOfTransactionId" IS NULL AND NOT EXISTS(SELECT 1 FROM inventory_transactions rv
        WHERE rv."organizationId"=$1 AND rv."reversalOfTransactionId"=m.id)
      AND m."referenceId"=e.id||':'||op."sourceId"
      AND op.receipt->>'itemId'=m."itemId" AND op.receipt->>'locationId'=m."locationId"
      AND op.receipt->>'totalCost'=m."totalCost"::text AND op.receipt->>'postingBatchId'=b.id
      AND r.status='REVIEWED' AND r."reviewedAt"<=e."approvedAt" AND r."reviewedById"<>r."createdById"
      AND r."reviewDigest"=e."manifestDigest" AND r."manifestDigest"=e."manifestDigest"
      AND e.status='ACTIVE' AND e."approvedById"<>r."createdById" AND e."appliedById"=e."approvedById"
      AND e."appliedAt" BETWEEN e."approvedAt" AND deadline AND e."cancelledAt" IS NULL
      AND e.reconciliation->>'reconciled'='true' AND e.reconciliation->>'executionId'=e.id
      AND e.reconciliation->'details' @> jsonb_build_array(jsonb_build_object('domain','STOCK',
        'sourceId',op."sourceId",'itemId',m."itemId",'locationId',m."locationId",
        'quantity',m.quantity::text,'value',m."totalCost"::text))
      AND j."sourceType"='OPENING_BALANCE' AND j."sourceId"=e.id AND j."postingPurpose"='OPENING_BALANCE'
      AND j."periodId"=e."periodId" AND j.currency=$6 AND j.status='POSTED' AND j."postedAt"<=deadline
      AND j."reversedAt" IS NULL AND j."reversalOfEntryId" IS NULL AND NOT EXISTS(SELECT 1 FROM journal_entries rv
        WHERE rv."organizationId"=$1 AND rv."reversalOfEntryId"=j.id)
      AND b.status='POSTED' AND b."postedAt"<=deadline AND b."reversedAt" IS NULL AND b."periodId"=j."periodId"
      AND b."sourceType"=j."sourceType" AND b."sourceId"=e.id AND b."postingPurpose"=j."postingPurpose"
      AND b."sourceVersion"=r.revision AND EXISTS(SELECT 1 FROM journal_entry_lines l
        WHERE l."organizationId"=$1 AND l."journalEntryId"=j.id
        HAVING sum(l.debit)>0 AND sum(l.debit)=sum(l.credit) AND sum(l.debit)::text=e.reconciliation->>'debit')
      AS "validOpening"
    FROM inventory_transactions m CROSS JOIN cutoff
    LEFT JOIN financial_opening_operations op ON op."organizationId"=$1 AND op.domain='STOCK'
      AND op.receipt->>'movementId'=m.id
    LEFT JOIN financial_opening_executions e ON e."organizationId"=$1 AND e.id=op."executionId"
    LEFT JOIN financial_opening_revisions r ON r."organizationId"=$1 AND r.id=e."revisionId"
    LEFT JOIN journal_entries j ON j."organizationId"=$1 AND j.id=e.reconciliation->>'journalEntryId'
    LEFT JOIN ledger_posting_batches b ON b."organizationId"=$1 AND b.id=j."postingBatchId"
    WHERE m."organizationId"=$1 AND m."itemId"=$2 AND m."locationId"=$3 AND m.type='INITIAL_STOCK' LIMIT 2`,
  [scope.organization,item,warehouse,scope.opensAtUtc,openedAt,scope.currency])
  // Duplicate positions are forbidden by the opening-position preview.
  return rows.length === 1 && rows[0].validOpening === true ? rows[0] : null
}

async function readSite(client, { plan, reconciliation: a, rehearsal: r }) {
  const { scope, staff } = plan
  const org = scope.organization
  const blockers = new Set()
  const fetch = async (sql, args) => (await client.query(sql, args)).rows
  const settlements = await fetch(`
    SELECT s.id,s."locationId" point,s."agentId" agent,s."posSessionId" session,s.currency,s."stockEventId" event,
      s."submittedById" cashier,s."reviewedById" reviewer,s."businessDate"::text AS day,s."cashReceiptReference" receipt,
      s."countedCash" counted,s."declaredCash" declared,s."salesTotal" gross,
      wh."managerId" AS "sourceManager",l."managerId" AS "pointManager",
      to_char(s."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "submittedAt",
      to_char(s."reviewedAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "approvedAt",
      a.id AS assignment,a."supervisorId",a."sourceLocationId" AS "assignedWarehouse",a."locationId" AS "assignedPoint",
      s.status='APPROVED' AND NOT s."isCancelled" AND s."replacesId" IS NULL AND s."reviewedAt" IS NOT NULL
        AND EXISTS(SELECT 1 FROM business_events e WHERE e."organizationId"=$1 AND e.id=s."stockEventId"
          AND e."sourceId"=s.id AND e."eventType"='stock.commercial_agent.settlement' AND e.status='APPLIED') AS approved,
      s."returnsInspected" inspected, wh.id warehouse,i.id item,i."trackBatches" batch,i."trackExpiry" expiry,
      i."trackSerialNumbers" serial,ag."custodyLocationId" custody,ag."quarantineLocationId" quarantine,
      p."sessionNumber" shift,t."terminalNumber" terminal,p."userId" operator,p.status AS "shiftStatus",
      p."terminalId",p.notes,to_char(p."startTime",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "openedAt",
      jsonb_build_object('sales',p."totalSales"::text,'tax',p."totalTax"::text,'discount',p."totalDiscount"::text,
        'transactionCount',p."transactionCount",'cash',p."cashTotal"::text,'card',p."cardTotal"::text,
        'mobileMoney',p."mobileMoneyTotal"::text,'bankTransfer',p."bankTransferTotal"::text,'credit',p."creditTotal"::text) totals,
      p."openingBalance" AS "drawerOpen",p."closingBalance" AS "drawerClose",p."expectedBalance" expected,p.variance,
      to_char(p."endTime",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "closedAt",
      s."createdAt" >= $8::timestamptz AND s."createdAt" < $9::timestamptz AND s."createdAt" >= p."startTime"
        AND p."endTime">=s."createdAt" AND p."endTime" <= $9::timestamptz AS "shiftTiming"
    FROM commercial_agent_settlements s
    JOIN organizations o ON o.id=$1 AND o."isActive" AND o."deletedAt" IS NULL AND o.timezone=$7 AND o.currency=s.currency
    JOIN commercial_agents ag ON ag.id=s."agentId" AND ag."organizationId"=$1 AND ag.code=$2 AND ag."isActive"
    JOIN locations l ON l.id=s."locationId" AND l."organizationId"=$1 AND l.code=$3 AND l."isActive" AND l."deletedAt" IS NULL
    JOIN locations wh ON wh."organizationId"=$1 AND wh.code=$4 AND wh."isActive" AND wh."deletedAt" IS NULL
    JOIN items i ON i."organizationId"=$1 AND i.sku=$5 AND i."isActive" AND i."deletedAt" IS NULL AND i."trackInventory"
    JOIN pos_sessions p ON p.id=s."posSessionId" AND p."organizationId"=$1 AND p."locationId"=l.id
    JOIN pos_terminals t ON t.id=p."terminalId" AND t."organizationId"=$1 AND t."locationId"=l.id AND t."isActive"
    LEFT JOIN LATERAL (SELECT * FROM commercial_agent_assignments aa WHERE aa."organizationId"=$1
      AND aa."agentId"=ag.id AND aa."effectiveAt"<=CURRENT_TIMESTAMP
      ORDER BY aa."effectiveAt" DESC, aa.id DESC LIMIT 1) a ON true
    WHERE s."organizationId"=$1 AND s.reference=$6 LIMIT 2`,
  [org,scope.agent,scope.salesPoint,scope.warehouse,scope.sku,a.settlementRef,scope.timeZone,scope.opensAtUtc,scope.stopsAtUtc])
  if (settlements.length !== 1) return { blockers: ["settlementScope"] }
  const [s] = settlements
  if ((s.assignedWarehouse && s.assignedWarehouse !== s.warehouse) ||
      (s.assignedPoint && s.assignedPoint !== s.point)) blockers.add("assignmentChanged")
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: scope.timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  if (!s.approved || s.currency !== scope.currency || s.day !== day.format(Date.parse(a.handoverAtUtc)) ||
      s.cashier !== staff.cashier || s.reviewer !== staff.settlementReviewer || s.operator !== staff.cashier ||
      s.receipt !== a.receiptRef || !eq(s.gross,r.gross) || !eq(s.declared,r.declared) || !eq(s.counted,r.counted) ||
      (!s.inspected && new Decimal(r.saleable).plus(r.quarantined).gt(0))) blockers.add("settlementEvidence")
  if (!["batch","expiry","serial"].every(k => s[k] === a.tracking[k])) blockers.add("itemTracking")
  if (!s.shiftTiming || !s.closedAt || !["CLOSED","RECONCILED"].includes(s.shiftStatus) || !eq(s.variance,0) ||
      s.terminal !== plan.workstation || s.shift !== a.drawerRef || !eq(s.drawerOpen,a.drawerOpen) ||
      !eq(s.drawerClose,a.drawerClose) || !eq(s.expected,a.drawerClose)) blockers.add("shiftClose")

  const drawer = await fetch(`
    SELECT x.id,x.type,x.amount,x."balanceBefore" AS before,x."balanceAfter" AS after,x."cashDrawerId" AS drawer,
      x."userId"=p."userId" AND d."locationId"=p."locationId" AND d."terminalId"=p."terminalId" AS valid
    FROM cash_drawer_transactions x JOIN pos_sessions p ON p.id=x."sessionId"
    JOIN cash_drawers d ON d.id=x."cashDrawerId"
    WHERE p."organizationId"=$1 AND p.id=$2 ORDER BY x."createdAt",x.id`,[org,s.session])
  const open = drawer.find(row => row.type === "OPENING_BALANCE"), close = drawer.find(row => row.type === "CLOSING_BALANCE")
  const shiftProof = await fetch(`
    SELECT e.id,e."actorId",e."locationId",e."registerId",e.payload,e."payloadHash",e."documentHash",
      to_char(e."occurredAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
      e."schemaVersion"=1 AND e.status='APPLIED' AND e."processedAt" IS NOT NULL AND e."sourceType"='CASH_DRAWER_CLOSE'
        AND e."idempotencyKey"='pos-shift:' || $2 || ':closed' AS valid,
      a.id AS "auditId",a."userId" auditor,a.changes
    FROM business_events e JOIN audit_logs a ON a."organizationId"=e."organizationId" AND a."entityId"=e."sourceId"
      AND a."entityType"='POSSession' AND a.action='POS_SHIFT_CLOSED'
    WHERE e."organizationId"=$1 AND e."sourceId"=$2 AND e."eventSource"='POS' AND e."eventType"='pos.shift.closed'
    ORDER BY e.id,a.id LIMIT 2`,[org,s.session])
  if (!verifyShiftProof(org,s,close,shiftProof)) blockers.add("shiftClose")
  const cashIn = drawer.filter(row => row.type === "CASH_IN")
  const separate = eq(a.separateCash,s.counted)
  if (!open || !close || drawer[0] !== open || drawer.at(-1) !== close ||
      !eq(open.before,0) || !eq(open.amount,a.drawerOpen) || !drawer.every(row => row.valid && row.drawer === open.drawer) ||
      !eq(open.after,a.drawerOpen) || !eq(close.before,a.drawerClose) || !eq(close.amount,a.drawerClose) ||
      !eq(close.after,a.drawerClose) || drawer.length !== cashIn.length + 2 || cashIn.length !== (separate ? 0 : 1) ||
      cashIn.some(x => !eq(x.before,a.drawerOpen) || !eq(x.after,a.drawerClose) || !eq(x.amount,s.counted))) {
    blockers.add("cashLog")
  }

  const rows = await fetch(`
    SELECT l.id,d.id dispatch,d.reference,d."sourceLocationId" warehouse,d."actorId" issuer,d."agentId" agent,
      d.currency,d."businessDate"::text AS day,d."stockEventId" event,dl."itemId" item,dl.sku,dl."unitPrice" price,
      dl."baseUnit" base,dl."unitLabel" unit,dl."conversionRate" conversion,dl."batchNumber" batch,
      dl."serialNumber" serial,dl."expiryDate"::text expiry,dl.quantity issued,l."soldQuantity" sold,
      l."saleableQuantity" saleable,l."damagedQuantity" quarantined,l."lineAmount" amount,
      to_char(d."createdAt",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS recorded,
      d."createdAt">=$3::timestamptz AND d."createdAt"<$4::timestamptz AS "inWindow",
      dl."remainingQuantity"=0 AND l."missingQuantity"=0 AND l."awaitingQuantity"=0 AND btrim(d.acknowledgement)<>''
        AND EXISTS(SELECT 1 FROM business_events e WHERE e.id=d."stockEventId" AND e."organizationId"=$1
          AND e."sourceId"=d.id AND e."eventType"='stock.commercial_agent.dispatch' AND e.status='APPLIED')
        AND NOT EXISTS(SELECT 1 FROM commercial_agent_recalls rc WHERE rc."organizationId"=$1
          AND rc."itemId"=dl."itemId" AND rc."batchNumber"=dl."batchNumber") AS valid,
      sn."batchNumber" IS NOT DISTINCT FROM dl."batchNumber" AND sn."expiryDate"::date IS NOT DISTINCT FROM dl."expiryDate"
        AND CASE WHEN l."soldQuantity"=1 THEN sn.status='SOLD' AND sn."locationId" IS NULL
          WHEN l."saleableQuantity"=1 THEN sn.status='AVAILABLE' AND sn."locationId"=$5
          ELSE sn.status::text=(CASE WHEN l."expiredQuantity"=1 THEN 'EXPIRED' ELSE 'DAMAGED' END)
            AND sn."locationId"=$6 END AS "serialValid"
    FROM commercial_agent_settlement_lines l
    JOIN commercial_agent_dispatch_lines dl ON dl.id=l."dispatchLineId" AND dl."organizationId"=$1
    JOIN commercial_agent_dispatches d ON d.id=dl."dispatchId" AND d."organizationId"=$1
    LEFT JOIN serial_numbers sn ON sn."organizationId"=$1 AND sn."itemId"=dl."itemId" AND sn."serialNumber"=dl."serialNumber"
    WHERE l."organizationId"=$1 AND l."settlementId"=$2 ORDER BY l.id LIMIT 501`,
  [org,s.id,scope.opensAtUtc,scope.stopsAtUtc,s.point,s.quarantine])
  verifyLines(rows,plan,a,s,blockers)
  const refs = [...new Set(rows.map(row => row.dispatch)),s.id]
  const sites = [s.warehouse,s.custody,s.point,s.quarantine]
  const movements = await fetch(`
    SELECT m.id,m."referenceId" ref,m."locationId" location,m."itemId" item,m.type,m.quantity units,m."totalCost" cost,
      m."batchNumber" batch,m."expiryDate"::date::text expiry,m."serialNumbers"[1] serial,
      cardinality(m."serialNumbers") AS "serialCount", m."reversalOfTransactionId" IS NOT NULL OR
        EXISTS(SELECT 1 FROM inventory_transactions rv WHERE rv."organizationId"=$1 AND rv."reversalOfTransactionId"=m.id) reversed
    FROM inventory_transactions m WHERE m."organizationId"=$1 AND (m."referenceId"=ANY($2::text[])
      OR (m."itemId"=$3 AND m."locationId"=ANY($4::text[]) AND m."recordedAt">=$5::timestamptz
        AND m."recordedAt"<$6::timestamptz AND m.type<>'INITIAL_STOCK')) ORDER BY m.id LIMIT 3001`,
  [org,refs,s.item,sites,scope.opensAtUtc,scope.stopsAtUtc])
  const levels = await fetch(`SELECT l."locationId" site,l."quantityOnHand" AS "onHand",l."quantityAvailable" available,l."totalValue" value
    FROM inventory_levels l JOIN locations loc ON loc.id=l."locationId" AND loc."organizationId"=$1
    WHERE l."itemId"=$2 AND l."locationId"=ANY($3::text[]) ORDER BY l."locationId"`,[org,s.item,sites])
  verifyStock(rows,movements,levels,a,r,s,blockers)

  const [issues] = await fetch(`
    SELECT EXISTS(SELECT 1 FROM ledger_posting_batches b WHERE b."organizationId"=$1 AND b."sourceType"='OPENING_BALANCE'
      AND b."sourceId"=ANY($2::text[]) AND b.status<>'POSTED') AS opening,
    EXISTS(SELECT 1 FROM commercial_agent_cases c WHERE c."organizationId"=$1 AND c."agentId"=$3 AND c."resolvedAt" IS NULL) AS incident,
    EXISTS(SELECT 1 FROM commercial_agent_changes c WHERE c."organizationId"=$1 AND c."settlementId"=$4) OR
    EXISTS(SELECT 1 FROM commercial_agent_shortages c WHERE c."organizationId"=$1 AND c."settlementId"=$4) AS changed,
    EXISTS(SELECT 1 FROM commercial_agent_settlements ss WHERE ss."organizationId"=$1 AND ss.id<>$4
      AND (ss."posSessionId"=$5 OR (ss."agentId"=$3 AND ss."businessDate"=$6::date))) AS extra,
    EXISTS(SELECT 1 FROM commercial_agent_dispatch_lines dl JOIN commercial_agent_dispatches d ON d.id=dl."dispatchId"
      WHERE dl."organizationId"=$1 AND d."organizationId"=$1 AND d."agentId"=$3 AND (dl."remainingQuantity"<>0 OR
        ((d."createdAt">=$7::timestamptz AND d."createdAt"<$8::timestamptz OR d.id=ANY($9::text[])) AND
        NOT EXISTS(SELECT 1 FROM commercial_agent_settlement_lines l WHERE l."organizationId"=$1 AND l."settlementId"=$4
          AND l."dispatchLineId"=dl.id)))) AS custody`,
  [org,sites.map(id => s.item + ":" + id),s.agent,s.id,s.session,s.day,scope.opensAtUtc,scope.stopsAtUtc,refs])
  const opening = await readOpening(client, scope, s.item, s.warehouse, s.openedAt)
  if (issues.opening || !opening) blockers.add("openingLedger")
  if (issues.incident || issues.changed || issues.extra || issues.custody) blockers.add("unresolvedActivity")

  const operators = [...new Set(Object.entries(staff).filter(([k]) => !k.endsWith("Lead")).map(([,id]) => id))]
  const access = await fetch(`
    SELECT u.id,r.id role,r.code,r.permissions FROM users u JOIN "_UserRoles" ur ON ur."B"=u.id
    JOIN roles r ON r.id=ur."A" AND r."organizationId"=$1
    WHERE u."organizationId"=$1 AND u.id=ANY($2::text[]) AND u."isActive" AND (u."emailVerified" OR u."isVerified")
      AND NOT u."isLocked" AND (u."lockedUntil" IS NULL OR u."lockedUntil"<=CURRENT_TIMESTAMP)
    ORDER BY u.id,r.id`,[org,operators])
  if (new Set(access.map(row => row.id)).size !== operators.length) blockers.add("staffAccess")
  const finance = await readFinance(client,{ organizationId:org, settlementId:s.id, agentId:s.agent, salesPointId:s.point,
    currency:s.currency, receiptRef:a.receiptRef, voucherRef:a.voucherRef })
  const f = finance.facts
  if (!["gross","tax","costOfSales","verified","accrued","paid","ratePercent"].every(key => eq(f[key],r[key])) ||
      !eq(f.net,r.eligibleNet) || f.taxRef !== plan.taxRef || f.month !== plan.commissionMonth) blockers.add("financialTotals")
  if (!["receiptPreparer","receiptPoster","depositVerifier","commissionPreparer","commissionApprover"]
    .every(key => staff[key] === f[key])) blockers.add("financeStaff")
  return {
    blockers: [...blockers,...finance.blockers], journalCount:f.journalCount ?? 0,
    lastIssue:rows.map(row => row.recorded).sort().at(-1), submittedAt:s.submittedAt, approvedAt:s.approvedAt,
    closedAt:s.closedAt, verifiedAt:f.verifiedAt, paidAt:f.paidAt,
    snapshotSha256:fingerprint([s,drawer,shiftProof,rows,movements,levels,opening,issues,access,f]),
  }
}

// A read-only checkpoint before EACH test delivery. It never reserves stock.
async function issueCapacity(client, plan, proposal) {
  const { scope } = plan
  const { rows } = await client.query(`
    SELECT i.id item,wh.id warehouse,i."sellingPrice" price,i."trackBatches" batch,i."trackExpiry" expiry,i."trackSerialNumbers" serial,
      CURRENT_TIMESTAMP >= $8::timestamptz AND CURRENT_TIMESTAMP < $13::timestamptz AS "serverInWindow",
      il."quantityAvailable" available,COALESCE(prev.units,0) issued,COALESCE(prev.gross,0) gross,prev.conflict,
      EXISTS(SELECT 1 FROM ledger_posting_batches b WHERE b."organizationId"=$1 AND b."sourceType"='OPENING_BALANCE'
        AND b."sourceId" IN (i.id||':'||wh.id,i.id||':'||l.id,i.id||':'||ag."custodyLocationId",i.id||':'||ag."quarantineLocationId")
        AND b.status<>'POSTED') AS opening,
      EXISTS(SELECT 1 FROM commercial_agent_cases c WHERE c."organizationId"=$1 AND c."agentId"=ag.id AND c."resolvedAt" IS NULL)
        OR EXISTS(SELECT 1 FROM commercial_agent_settlements s WHERE s."organizationId"=$1 AND s."agentId"=ag.id
          AND (s."createdAt">=$8::timestamptz OR s.status='SUBMITTED' OR (s.status='REJECTED' AND NOT s."isCancelled"
            AND NOT EXISTS(SELECT 1 FROM commercial_agent_settlements n WHERE n."organizationId"=$1 AND n."replacesId"=s.id))))
        AS frozen,
      EXISTS(SELECT 1 FROM commercial_agent_dispatches d WHERE d."organizationId"=$1 AND upper(d.reference)=upper($9)) duplicate,
      (SELECT to_char(p."startTime",'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        FROM pos_sessions p JOIN pos_terminals t ON t.id=p."terminalId" AND t."currentSessionId"=p.id
        WHERE p."organizationId"=$1 AND t."organizationId"=$1 AND t."isActive" AND p."locationId"=l.id AND t."locationId"=l.id
          AND p.status='ACTIVE' AND p."userId"=$10 AND t."terminalNumber"=$11) AS "openedAt"
    FROM organizations o
    JOIN commercial_agents ag ON ag."organizationId"=o.id AND ag.code=$2 AND ag."isActive"
    JOIN locations wh ON wh."organizationId"=o.id AND wh.code=$3 AND wh."isActive" AND wh."deletedAt" IS NULL
    JOIN locations l ON l."organizationId"=o.id AND l.code=$4 AND l."isActive" AND l."deletedAt" IS NULL
    JOIN items i ON i."organizationId"=o.id AND i.sku=$5 AND i."isActive" AND i."deletedAt" IS NULL AND i."trackInventory" AND NOT i."isDiscontinued"
    JOIN inventory_levels il ON il."itemId"=i.id AND il."locationId"=wh.id
    LEFT JOIN LATERAL (SELECT * FROM commercial_agent_assignments aa WHERE aa."organizationId"=o.id AND aa."agentId"=ag.id
      AND aa."effectiveAt"<=CURRENT_TIMESTAMP
      ORDER BY aa."effectiveAt" DESC, aa.id DESC LIMIT 1) a ON true
    CROSS JOIN LATERAL (
      SELECT sum(dl.quantity) units,sum(dl.quantity*dl."unitPrice") gross,
        bool_or(d."createdAt"<$8::timestamptz OR d."sourceLocationId"<>wh.id OR dl."itemId"<>i.id
          OR dl."unitPrice"<>i."sellingPrice" OR dl."remainingQuantity"<>dl.quantity OR d."actorId"<>$12) conflict
      FROM commercial_agent_dispatches d JOIN commercial_agent_dispatch_lines dl ON dl."dispatchId"=d.id AND dl."organizationId"=o.id
      WHERE d."organizationId"=o.id AND d."agentId"=ag.id AND (d."createdAt">=$8::timestamptz OR dl."remainingQuantity">0)
    ) prev
    WHERE o.id=$1 AND o."isActive" AND o."deletedAt" IS NULL AND o.currency=$6 AND o.timezone=$7
      AND (a."sourceLocationId" IS NULL OR a."sourceLocationId"=wh.id) AND (a."locationId" IS NULL OR a."locationId"=l.id)`,
  [scope.organization,scope.agent,scope.warehouse,scope.salesPoint,scope.sku,scope.currency,scope.timeZone,
    scope.opensAtUtc,proposal.reference,plan.staff.cashier,plan.workstation,plan.staff.issuer,scope.stopsAtUtc])
  if (rows.length !== 1) return ["issueScope"]
  const row = rows[0], blockers = []
  if (!row.serverInWindow) blockers.push("outsideIssueWindow")
  if (row.opening || !(await readOpening(client, scope, row.item, row.warehouse, row.openedAt))) blockers.push("openingLedger")
  if (row.duplicate) blockers.push("lookupOriginalDispatch")
  if (!row.openedAt) blockers.push("cashierShift")
  if (row.frozen || row.conflict) blockers.push("unresolvedActivity")
  if (!eq(row.price,scope.unitPrice) || !["batch","expiry","serial"].every(k => row[k] === plan.tracking[k])) blockers.push("catalogChanged")
  const quantity = new Decimal(proposal.quantity)
  if (quantity.gt(row.available) || (plan.tracking.serial && !quantity.isInteger())) blockers.push("availableStock")
  if (quantity.plus(row.issued).gt(scope.maxQuantity) || quantity.mul(scope.unitPrice).plus(row.gross).gt(scope.maxGross)) blockers.push("cumulativeExposure")
  return blockers
}

module.exports = { databaseName, inTestSnapshot, readSite, issueCapacity, verifyShiftProof, readOpening }
