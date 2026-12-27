import { MobileMoneyHmacAdapter, StandardStatementAdapter } from "../adapters/mobile-money-hmac.adapter"

const bank = new StandardStatementAdapter("TEST_BANK","BANK_STATEMENT")
const row = {direction:"CREDIT", providerTransactionId:"RETURN-120",providerReference:"JULY-CREDIT",
  amount:"100.00",currency:"XAF",date:"2026-07-02T09:00:00Z"}
function parse(changes: Record<string, unknown>) {
  return bank.parseStatement({rawContent:JSON.stringify([{...row,...changes}])})
}

describe("bank statement return references", () => {
  it("retains the independent credit identifier and hashes the bank's original payment references", () => {
    const incoming = {originalProviderTransactionId:"JUNE-DEBIT",originalProviderReference:"PAY-60-40",bankReturnReason:"Beneficiary account closed"}
    const result = parse(incoming)
    expect(result.sourceType).toBe("BANK_STATEMENT")
    expect(result.lines[0]).toMatchObject({providerTransactionId:"RETURN-120",direction:"CREDIT",rawLineHash:expect.stringMatching(/^[0-9a-f]{64}$/),
      metadata:{bankReturn:{originalProviderTransactionId:"JUNE-DEBIT",originalProviderReference:"PAY-60-40",reason:"Beneficiary account closed"}}})
    expect(parse({...incoming,originalProviderReference:"OTHER"}).lines[0].rawLineHash).not.toBe(result.lines[0].rawLineHash)
  })
  it("keeps an ordinary credit unclassified and preserves mobile statement provenance", () => {
    expect(parse({description:"Return for June"}).lines[0].metadata).not.toHaveProperty("bankReturn")
    const mobile = new MobileMoneyHmacAdapter("TEST_MOBILE")
    const untouched = mobile.parseStatement({rawContent:JSON.stringify([{...row,originalProviderReference:"PAY-60-40"}])})
    expect(untouched.sourceType).toBe("MOBILE_MONEY_STATEMENT")
    expect(untouched.lines[0].metadata).not.toHaveProperty("bankReturn")
    expect(mobile.fingerprintStatementLine(untouched.lines[0])).toBe(bank.fingerprintStatementLine(parse({}).lines[0]))
  })
  it.each([
    {originalProviderReference:"PAY-60-40",direction:"DEBIT"},
    {originalProviderTransactionId:"RETURN-120"},
    {bankReturnReason:"Payment returned"},
    {originalProviderReference:"PAY-60-40",providerTransactionId:null},
    {originalProviderTransactionId:"x".repeat(192)},
  ])("refuses an incomplete or inconsistent return reference", fields => {
    expect(()=>parse(fields)).toThrow()
  })
})
