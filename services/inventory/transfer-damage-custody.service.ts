import "server-only"
import { Prisma } from "@prisma/client"
import { assertStockReservationFloor } from "./stock-reservation-floor"
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from "@/services/_shared/action-errors"
import { getOpenPeriodForDate } from "@/services/accounting/periods.service"
import { hashBusinessPayload } from "@/services/events/business-event.service"
import { recordInventoryValuationCloseInvalidationInTx } from "./inventory-close-invalidation.service"
import { remainingTransferShare } from "./transfer-tracking-posting"

type Tx = Prisma.TransactionClient
type Scope = { organizationId: string; transferId: string; actorId: string; now: Date }
type Intake = Scope & { allocationId: string; quantity: Prisma.Decimal }
type Disposition = Scope & { caseId: string; operation: "RELEASE" | "REQUEST_DISCARD" | "WRITE_OFF"; reason: string }

const changed = () => new ConflictError("The allocation or quarantine balance changed. Refresh and review its custody.")
async function lockTransfer(tx: Tx, c: Scope) {
  const rows = await tx.$queryRaw<{id: string}[]>`SELECT id FROM stock_transfers
    WHERE id=${c.transferId} AND "organizationId"=${c.organizationId} AND "deletedAt" IS NULL FOR UPDATE`
  if (!rows.length) throw new NotFoundError("Transfer unavailable.")
}

async function allocation(tx: Tx, c: Scope, allocationId: string) {
  const a = await tx.stockTransferAllocation.findFirst({
    where: {id:allocationId, organizationId:c.organizationId,transferId:c.transferId},
    include: {
      serial: true, dispatchMovement:true, transferLine:true,
      transfer:{include:{fromLocation:true,toLocation:true,organization:{select:{currency:true}}}},
    },
  })
  if(!a) throw new NotFoundError("Dispatched allocation unavailable.")
  const t=a.transfer, m=a.dispatchMovement
  // A reversal binds to the original movement by foreign key. Lock that movement
  // before checking its lineage so intake and inspection use the same evidence.
  const original = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM inventory_transactions
    WHERE id=${m.id} AND "organizationId"=${c.organizationId} AND "reversalOfTransactionId" IS NULL FOR UPDATE`
  if (original.length !== 1 || await tx.inventoryTransaction.findUnique({
    where: { reversalOfTransactionId: m.id }, select: { id: true },
  })) throw new ConflictError("The original dispatch was reversed. Review the transfer before recording damage.")
  if(!t.toLocation.isActive || t.toLocation.deletedAt || t.toLocation.organizationId!==c.organizationId ||
    t.fromLocation.organizationId!==c.organizationId || t.organization.currency!==a.currency ||
    m.organizationId!==c.organizationId || m.itemId!==a.itemId || m.locationId!==t.fromLocationId ||
    m.type!=="TRANSFER_OUT" || m.referenceType!=="STOCK_TRANSFER" || m.referenceId!==t.id ||
    m.effectiveAt>c.now || !m.quantity.lt(0) || m.batchNumber!==a.batchNumber ||
    m.expiryDate?.getTime()!==a.expiryDate?.getTime() || (a.serial && !m.serialNumbers.includes(a.serial.serialNumber))) throw changed()
  if (!a.serialId && !a.batchNumber && !a.expiryDate) throw new BusinessRuleError("Identify the original dispatched serial, lot or expiry before reporting damage.")
  return a
}
type Allocation=Awaited<ReturnType<typeof allocation>>

async function levelFor(tx: Tx, a: Allocation) {
  const level=await tx.inventoryLevel.findUnique({where:{itemId_locationId:{itemId:a.itemId,locationId:a.transfer.toLocationId}}})
  if(!level)throw changed()
  return level
}
async function changeSerial(tx: Tx, c: Scope, a: Allocation, fromTransit:boolean, status:"DAMAGED"|"AVAILABLE"|"WRITTEN_OFF",quantity:Prisma.Decimal) {
  if(!a.serialId)return
  if(!quantity.eq(1))throw changed()
  const result=await tx.serialNumber.updateMany({
    where:{id:a.serialId,organizationId:c.organizationId,itemId:a.itemId,status:fromTransit?"IN_TRANSIT":"DAMAGED",
      locationId:fromTransit?null:a.transfer.toLocationId,inTransitTransferLineId:fromTransit?a.transferLineId:null,
      batchNumber:a.batchNumber,expiryDate:a.expiryDate},
    data:{status,locationId:a.transfer.toLocationId,inTransitTransferLineId:null},
  })
  if(result.count!==1)throw changed()
}

export async function quarantineTransferDamageInTx(tx: Tx,c:Intake) {
  await lockTransfer(tx,c)
  const a=await allocation(tx,c,c.allocationId),t=a.transfer
  if(!["IN_TRANSIT","PARTIALLY_RECEIVED"].includes(t.status))throw new BusinessRuleError("Only outstanding dispatched units can enter destination quarantine.")
  const period=await getOpenPeriodForDate(c.organizationId,c.now,tx)
  const quantity=new Prisma.Decimal(c.quantity)
  if(!quantity.isFinite() || quantity.decimalPlaces()>3 || !quantity.gt(0))throw new BusinessRuleError("Enter a positive quantity with up to three decimal places.")
  const carryingValue=remainingTransferShare(a,quantity), level=await levelFor(tx,a)
  if(a.transferLine.shippedQuantity.minus(a.transferLine.receivedQuantity).minus(a.transferLine.disposedQuantity).lt(quantity))throw changed()
  await changeSerial(tx,c,a,true,"DAMAGED",quantity)
  const moved=await tx.inventoryLevel.updateMany({where:{id:level.id,version:level.version,quantityInTransit:{gte:quantity}},
    data:{quantityInTransit:{decrement:quantity},quantityQuarantined:{increment:quantity},quarantinedValue:{increment:carryingValue},
      lastTransactionAt:c.now,version:{increment:1}}})
  if(moved.count!==1)throw changed()
  const settled=await tx.stockTransferAllocation.updateMany({where:{id:a.id,organizationId:c.organizationId,
    receivedQuantity:a.receivedQuantity,receivedValue:a.receivedValue,disposedQuantity:a.disposedQuantity,disposedValue:a.disposedValue},
    data:{receivedQuantity:{increment:quantity},receivedValue:{increment:carryingValue}}})
  if(settled.count!==1)throw changed()
  await tx.stockTransferLine.update({where:{id:a.transferLineId},data:{receivedQuantity:{increment:quantity}}})
  const record=await tx.stockTransferDamage.create({data:{
    organizationId:c.organizationId,allocationId:a.id,itemId:a.itemId,destinationLocationId:t.toLocationId,
    quantity,carryingValue,currency:a.currency,reportedById:c.actorId,createdAt:c.now,
  }})
  const lines=await tx.stockTransferLine.findMany({where:{transferId:c.transferId},select:{shippedQuantity:true,receivedQuantity:true,disposedQuantity:true}})
  const complete=lines.length>0 && lines.every(l=>l.shippedQuantity.eq(l.receivedQuantity.plus(l.disposedQuantity)))
  await recordInventoryValuationCloseInvalidationInTx(tx,{organizationId:c.organizationId,sourceId:record.id,periodId:period.id,
    occurredAt:c.now,actorId:c.actorId,documentHash:hashBusinessPayload({caseId:record.id,allocationId:a.id,quantity:quantity.toFixed(3),carryingValue:carryingValue.toFixed(2)})})
  return {caseId:record.id,quantity,carryingValue,currency:a.currency,complete,dispatchMovementId:a.dispatchMovementId,
    dispatchedAt:a.dispatchMovement.effectiveAt,allocationId:a.id,reviewedById:null,adjustmentId:null}
}

export async function resolveTransferDamageCustodyInTx(tx: Tx,c:Disposition) {
  await lockTransfer(tx,c)
  const record=await tx.stockTransferDamage.findFirst({where:{id:c.caseId,organizationId:c.organizationId,allocation:{transferId:c.transferId}}})
  if(!record)throw new NotFoundError("Damage case unavailable.")
  const a=await allocation(tx,c,record.allocationId), level=await levelFor(tx,a)
  const {quantity,carryingValue,currency}=record
  if(record.destinationLocationId!==a.transfer.toLocationId || record.itemId!==a.itemId || record.currency!==a.currency ||
    level.quantityQuarantined.lt(quantity)||level.quarantinedValue.lt(carryingValue))throw changed()
  if(record.reportedById===c.actorId || (c.operation==="WRITE_OFF" && (!record.reviewedById || record.reviewedById===c.actorId)))
    throw new ForbiddenError("Independent destination inspection and Finance approval are required.")
  if(record.status!==(c.operation==="WRITE_OFF"?"DISCARD_REQUESTED":"QUARANTINED"))throw changed()
  if(a.serialId && (!a.serial || a.serial.status!=="DAMAGED" || a.serial.locationId!==record.destinationLocationId ||
    a.serial.inTransitTransferLineId!==null || a.serial.batchNumber!==a.batchNumber || a.serial.expiryDate?.getTime()!==a.expiryDate?.getTime())) throw changed()
  const result={caseId:record.id,quantity,carryingValue,currency,allocationId:a.id,dispatchedAt:a.dispatchMovement.effectiveAt,
    dispatchMovementId:a.dispatchMovementId,reviewedById:record.reviewedById,adjustmentId:null as string|null}
  if(c.operation==="REQUEST_DISCARD"){
    await tx.stockTransferDamage.update({where:{id:record.id},data:{status:"DISCARD_REQUESTED",reviewedById:c.actorId,reviewedAt:c.now}})
    return {...result,reviewedById:c.actorId}
  }
  if(c.operation==="RELEASE"){
    assertStockReservationFloor(level)
    const period=await getOpenPeriodForDate(c.organizationId,c.now,tx)
    if(a.expiryDate && a.expiryDate.toISOString().slice(0,10)<c.now.toISOString().slice(0,10))
      throw new BusinessRuleError("Expired quarantined stock cannot be released for sale.")
    const [item] = await tx.$queryRaw<{ trackSerialNumbers: boolean; trackBatches: boolean; trackExpiry: boolean }[]>`
      SELECT "trackSerialNumbers","trackBatches","trackExpiry" FROM items
      WHERE id=${a.itemId} AND "organizationId"=${c.organizationId} AND "isActive" AND "trackInventory"
        AND NOT "isDiscontinued" AND "deletedAt" IS NULL FOR SHARE`
    if (!item) throw new BusinessRuleError("The item must be active and stock-tracked before release.")
    if ((item.trackSerialNumbers && !a.serialId) || (item.trackBatches && !a.batchNumber) || (item.trackExpiry && !a.expiryDate))
      throw new BusinessRuleError("The dispatch evidence does not meet the item's current tracking requirements. Keep the goods in quarantine.")
    const onHand=level.quantityOnHand.plus(quantity),value=level.totalValue.plus(carryingValue)
    const moved=await tx.inventoryLevel.updateMany({where:{id:level.id,version:level.version,quantityQuarantined:{gte:quantity},quarantinedValue:{gte:carryingValue}},
      data:{quantityQuarantined:{decrement:quantity},quarantinedValue:{decrement:carryingValue},quantityOnHand:onHand,quantityAvailable:{increment:quantity},
        totalValue:value,averageCost:value.div(onHand).toDecimalPlaces(2),lastTransactionAt:c.now,version:{increment:1}}})
    if(moved.count!==1)throw changed()
    await changeSerial(tx,c,a,false,"AVAILABLE",quantity)
    const movement=await tx.inventoryTransaction.create({data:{organizationId:c.organizationId,itemId:a.itemId,locationId:record.destinationLocationId,
      createdById:c.actorId,type:"TRANSFER_IN",quantity,unitCost:a.dispatchMovement.unitCost,totalCost:carryingValue,balanceAfter:onHand,
      referenceType:"STOCK_TRANSFER",referenceId:c.transferId,referenceNumber:a.transfer.transferNumber,batchNumber:a.batchNumber,
      expiryDate:a.expiryDate,serialNumbers:a.serial?[a.serial.serialNumber]:[],notes:"Release of inspected damage case "+record.id,
      effectiveAt:c.now,recordedAt:c.now,timeProvenance:"EXPLICIT_SOURCE_TIME"},select:{id:true}})
    await tx.stockTransferAllocationReceipt.create({data:{organizationId:c.organizationId,itemId:a.itemId,allocationId:a.id,movementId:movement.id,quantity,value:carryingValue}})
    await tx.stockTransferDamage.update({where:{id:record.id},data:{status:"RELEASED",releaseMovementId:movement.id,reviewedById:c.actorId,reviewedAt:c.now}})
    await recordInventoryValuationCloseInvalidationInTx(tx,{organizationId:c.organizationId,sourceId:movement.id,periodId:period.id,occurredAt:c.now,
      actorId:c.actorId,documentHash:hashBusinessPayload({caseId:record.id,movementId:movement.id,value:carryingValue.toFixed(2)})})
    return {...result,reviewedById:c.actorId}
  }
  // Finance posts the journal, writes period proof and invalidates the close in this same transaction.
  const meta={source:"TRANSFER_DAMAGE",custody:"DESTINATION_QUARANTINE",caseId:record.id,allocationId:a.id,transferId:c.transferId}
  const evidenceHash=hashBusinessPayload({...meta,dispatchMovementId:a.dispatchMovementId,quantity:quantity.toFixed(3),
    carryingValue:carryingValue.toFixed(2),currency,reportedById:record.reportedById,reviewedById:record.reviewedById})
  const adjustment=await tx.stockAdjustment.create({data:{organizationId:c.organizationId,locationId:record.destinationLocationId,
    adjustmentNumber:"TD-"+record.id,type:"WRITE_OFF",status:"COMPLETED",createdById:record.reportedById,approvedById:record.reviewedById,
    approvedAt:record.reviewedAt,adjustmentDate:c.now,reason:c.reason,notes:"Destination quarantine disposition",evidenceHash,documentHash:evidenceHash,metadata:meta,
    lines:{create:{itemId:a.itemId,systemQuantity:level.quantityQuarantined,actualQuantity:level.quantityQuarantined.minus(quantity),
      adjustedQuantity:quantity.negated(),unitCost:carryingValue.div(quantity).toDecimalPlaces(2),totalCost:carryingValue,evidenceHash,metadata:meta}}},select:{id:true}})
  const removed=await tx.inventoryLevel.updateMany({where:{id:level.id,version:level.version,quantityQuarantined:{gte:quantity},quarantinedValue:{gte:carryingValue}},
    data:{quantityQuarantined:{decrement:quantity},quarantinedValue:{decrement:carryingValue},lastTransactionAt:c.now,version:{increment:1}}})
  if(removed.count!==1)throw changed()
  await changeSerial(tx,c,a,false,"WRITTEN_OFF",quantity)
  await tx.stockTransferDamage.update({where:{id:record.id},data:{status:"WRITTEN_OFF",adjustmentId:adjustment.id}})
  return {...result,adjustmentId:adjustment.id}
}
