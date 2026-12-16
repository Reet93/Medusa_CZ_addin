import { describe, it, expect, vi, beforeEach } from "vitest"
import { AbraFlexiClient, AbraFlexiApiError } from "../abra-flexi-client"
import {
  ABRA_FLEXI_VAT_RATE_CODE_BASIC,
  ABRA_FLEXI_PAYMENT_STATUS_CODE_PAID_MANUALLY,
  ABRA_FLEXI_DOCUMENT_TYPE_CODE_CREDIT_NOTE,
} from "../../types"
import type { AbraFlexiInvoicePayload, AbraFlexiCreditNotePayload } from "../../types"

const opts = {
  baseUrl: "https://demo.flexibee.eu:5434",
  company: "demo_company",
  username: "winstrom",
  password: "winstrom",
}

const payload: AbraFlexiInvoicePayload = {
  externalCode: "ext:medusa-order:ord_123",
  currency: "CZK",
  issueDate: "2026-09-03",
  dueDate: "2026-09-17",
  customer: {
    name: "Jan Novák",
    street: "Hlavní 1",
    city: "Praha",
    postalCode: "11000",
    countryCode: "CZ",
  },
  lines: [{ name: "Tričko", quantity: 2, unitPrice: 299 }],
  vatPayer: false,
}

describe("bounded ABRA requests", () => {
  it.each(["headers", "json", "pdf", "invoice", "payment"])(
    "aborts a stalled %s request including body consumption",
    async (stage) => {
      vi.useFakeTimers()
      let signal: AbortSignal | undefined
      const fetchFn = vi.fn(async (_url: any, init: any) => {
        signal = init.signal
        if (stage === "headers") return new Promise<Response>(() => {})
        return {
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
          arrayBuffer: () => new Promise(() => {}),
        } as unknown as Response
      })
      const client = new AbraFlexiClient({ ...opts, requestTimeoutMs: 100, fetchFn } as any)
      try {
        const request =
          stage === "pdf"
            ? client.getInvoicePdf("ext:medusa-credit:o:r")
            : stage === "invoice"
              ? client.createInvoice(payload)
              : stage === "payment"
                ? client.recordPayment({ invoiceExternalCode: payload.externalCode })
                : client.createCreditNote({
                    ...payload,
                    externalCode: "ext:medusa-credit:o:r",
                    originalInvoiceExternalCode: payload.externalCode,
                  })
        let outcome: unknown = "pending"
        const settled = request.then(
          () => {
            outcome = "resolved"
          },
          (error) => {
            outcome = error
          }
        )
        await vi.advanceTimersByTimeAsync(101)
        expect(outcome).toMatchObject({ name: "AbraFlexiApiError", retryable: true })
        await settled
        expect(signal?.aborted).toBe(true)
        expect(fetchFn).toHaveBeenCalledTimes(1)
      } finally {
        vi.useRealTimers()
      }
    }
  )
})

let mockFetchFn: ReturnType<typeof vi.fn> | null = null

function mockFetchOnce(status: number, body: unknown) {
  if (!mockFetchFn) {
    mockFetchFn = vi.fn()
    globalThis.fetch = mockFetchFn as unknown as typeof fetch
  }
  mockFetchFn.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  })
}

describe("AbraFlexiClient.createInvoice", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  it("PUTs to the faktura-vydana collection URL with Basic auth", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "12345" }] } })
    const client = new AbraFlexiClient(opts)
    await client.createInvoice(payload)
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(call[0]).toBe("https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana.json")
    expect(call[1].method).toBe("PUT")
    expect(call[1].headers.Authorization).toBe(
      "Basic " + Buffer.from("winstrom:winstrom").toString("base64")
    )
    expect(call[1].headers["Content-Type"]).toBe("application/json")
  })

  it("sends the external id, dates, currency, and customer fields", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "12345" }] } })
    await new AbraFlexiClient(opts).createInvoice(payload)
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    const body = JSON.parse(call[1].body)
    const invoice = body.winstrom["faktura-vydana"]
    expect(invoice.id).toBe("ext:medusa-order:ord_123")
    expect(invoice.datVyd).toBe("2026-09-03")
    expect(invoice.splatnost).toBe("2026-09-17")
    expect(invoice.mena).toBe("code:CZK")
    expect(invoice.nazFirma).toBe("Jan Novák")
    expect(invoice.ulice).toBe("Hlavní 1")
    expect(invoice.mesto).toBe("Praha")
    expect(invoice.psc).toBe("11000")
    expect(invoice.stat).toBe("code:CZ")
  })

  it("sends the number series and the description only when given", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "2" }] } })
    const client = new AbraFlexiClient(opts)
    await client.createInvoice(payload)
    await client.createInvoice({ ...payload, series: "KASA", description: "Prodej na akci" })
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const plain = JSON.parse(calls[0]![1].body).winstrom["faktura-vydana"]
    const event = JSON.parse(calls[1]![1].body).winstrom["faktura-vydana"]
    expect(plain.rada).toBeUndefined()
    expect(plain.popis).toBeUndefined()
    expect(event.rada).toBe("code:KASA")
    expect(event.popis).toBe("Prodej na akci")
  })

  // Flexi appends line items on an upsert by default; a retried PUT for the same
  // order must replace them, not duplicate them (seen live on the reet-server Flexi).
  it("replaces the invoice lines on every write", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).createInvoice(payload)
    const body = JSON.parse(
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].body
    )
    expect(body.winstrom["faktura-vydana"]["polozkyFaktury@removeAll"]).toBe("true")
  })

  it("omits ic/dic when not provided, and includes them when present", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).createInvoice(payload)
    let body = JSON.parse(
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].body
    )
    expect(body.winstrom["faktura-vydana"].ic).toBeUndefined()

    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).createInvoice({
      ...payload,
      customer: { ...payload.customer, ico: "25063677", dic: "CZ25063677" },
    })
    body = JSON.parse(
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[1]![1].body
    )
    expect(body.winstrom["faktura-vydana"].ic).toBe("25063677")
    expect(body.winstrom["faktura-vydana"].dic).toBe("CZ25063677")
  })

  it("sends each line without VAT fields when vatRate is unset (non-payer)", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).createInvoice(payload)
    const body = JSON.parse(
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].body
    )
    const line = body.winstrom["faktura-vydana"].polozkyFaktury[0]["faktura-vydana-polozka"]
    expect(line).toEqual({ nazev: "Tričko", mnozMj: 2, cenaMj: 299 })
  })

  it("tags each line with the basic VAT rate code when vatRate is set (payer)", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).createInvoice({
      ...payload,
      vatPayer: true,
      lines: [{ name: "Tričko", quantity: 2, unitPrice: 299, vatRate: 0.21 }],
    })
    const body = JSON.parse(
      (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1].body
    )
    const line = body.winstrom["faktura-vydana"].polozkyFaktury[0]["faktura-vydana-polozka"]
    expect(line.typCenyDphK).toBe("typCeny.bezDph")
    expect(line.typSzbDphK).toBe(ABRA_FLEXI_VAT_RATE_CODE_BASIC)
  })

  it("resolves with the numeric id and our external code", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "12345" }] } })
    const result = await new AbraFlexiClient(opts).createInvoice(payload)
    expect(result).toEqual({ id: "12345", code: "ext:medusa-order:ord_123" })
  })

  it("throws a retryable AbraFlexiApiError on a 5xx response", async () => {
    mockFetchOnce(500, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "boom" }] }] },
    })
    await expect(new AbraFlexiClient(opts).createInvoice(payload)).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 500,
      retryable: true,
      message: "boom",
    })
  })

  it("throws a non-retryable AbraFlexiApiError on a 400 response", async () => {
    mockFetchOnce(400, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "Invalid mena" }] }] },
    })
    await expect(new AbraFlexiClient(opts).createInvoice(payload)).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 400,
      retryable: false,
      message: "Invalid mena",
    })
  })

  it("falls back to a generic message when the error body has no errors array", async () => {
    mockFetchOnce(401, {})
    await expect(new AbraFlexiClient(opts).createInvoice(payload)).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 401,
      retryable: false,
      message: "Abra Flexi HTTP 401",
    })
  })

  it("throws a retryable error on a network failure", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNRESET")) as unknown as typeof fetch
    await expect(new AbraFlexiClient(opts).createInvoice(payload)).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 0,
      retryable: true,
    })
  })
})

describe("AbraFlexiClient.recordPayment", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  it("PUTs to the faktura-vydana collection URL with Basic auth", async () => {
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "1" }] } })
    const client = new AbraFlexiClient(opts)
    await client.recordPayment({ invoiceExternalCode: "ext:medusa-order:ord_123" })
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(call[0]).toBe("https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana.json")
    expect(call[1].method).toBe("PUT")
    expect(call[1].headers.Authorization).toBe(
      "Basic " + Buffer.from("winstrom:winstrom").toString("base64")
    )
    expect(call[1].headers["Content-Type"]).toBe("application/json")
  })

  it("sends only the invoice id and the manual-paid status code", async () => {
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "1" }] } })
    await new AbraFlexiClient(opts).recordPayment({
      invoiceExternalCode: "ext:medusa-order:ord_123",
    })
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    const body = JSON.parse(call[1].body)
    expect(body.winstrom["faktura-vydana"]).toEqual({
      id: "ext:medusa-order:ord_123",
      stavUhrK: "stavUhr.uhrazenoRucne",
    })
  })

  it("resolves with the numeric id", async () => {
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "42" }] } })
    const result = await new AbraFlexiClient(opts).recordPayment({
      invoiceExternalCode: "ext:medusa-order:ord_123",
    })
    expect(result).toEqual({ id: "42" })
  })

  it("throws a retryable AbraFlexiApiError on a 5xx response", async () => {
    mockFetchOnce(500, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "boom" }] }] },
    })
    await expect(
      new AbraFlexiClient(opts).recordPayment({ invoiceExternalCode: "ext:medusa-order:ord_123" })
    ).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 500,
      retryable: true,
      message: "boom",
    })
  })

  it("throws a non-retryable AbraFlexiApiError on a 404 response (invoice not found)", async () => {
    mockFetchOnce(404, {
      winstrom: {
        success: false,
        results: [{ id: "0", errors: [{ message: "Record not found" }] }],
      },
    })
    await expect(
      new AbraFlexiClient(opts).recordPayment({ invoiceExternalCode: "ext:medusa-order:ord_123" })
    ).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 404,
      retryable: false,
      message: "Record not found",
    })
  })

  it("throws a retryable error on a network failure", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNRESET")) as unknown as typeof fetch
    await expect(
      new AbraFlexiClient(opts).recordPayment({ invoiceExternalCode: "ext:medusa-order:ord_123" })
    ).rejects.toMatchObject({ name: "AbraFlexiApiError", status: 0, retryable: true })
  })
})

describe("AbraFlexiClient.createCreditNote", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  const creditNotePayload: AbraFlexiCreditNotePayload = {
    externalCode: "ext:medusa-credit:ord_123:ref_1",
    originalInvoiceExternalCode: "ext:medusa-order:ord_123",
    currency: "CZK",
    issueDate: "2026-09-07",
    dueDate: "2026-09-21",
    customer: { name: "Jan Novák", countryCode: "CZ" },
    lines: [{ name: "Refund", quantity: -1, unitPrice: 100 }],
    vatPayer: false,
  }

  it("PUTs twice to the same faktura-vydana collection URL: create, then link", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "555" }] } })
    await new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0]![0]).toBe("https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana.json")
    expect(calls[0]![1].method).toBe("PUT")
    expect(calls[1]![0]).toBe("https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana.json")
    expect(calls[1]![1].method).toBe("PUT")
  })

  it("sends typDokl DOBROPIS, the record's own code, and its own line items on the first PUT", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "555" }] } })
    await new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const record = JSON.parse(calls[0]![1].body).winstrom["faktura-vydana"]
    expect(record.id).toBe("ext:medusa-credit:ord_123:ref_1")
    expect(record.typDokl).toBe(`code:${ABRA_FLEXI_DOCUMENT_TYPE_CODE_CREDIT_NOTE}`)
    expect(record.mena).toBe("code:CZK")
    expect(record.polozkyFaktury[0]["faktura-vydana-polozka"]).toEqual({
      nazev: "Refund",
      mnozMj: -1,
      cenaMj: 100,
    })
  })

  it("sends only the link field, addressing the credit note's own code, on the second PUT", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "555" }] } })
    await new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const secondBody = JSON.parse(calls[1]![1].body)
    expect(secondBody.winstrom["faktura-vydana"]).toEqual({
      id: "ext:medusa-credit:ord_123:ref_1",
      "vytvor-vazbu-dobropis": { dobropisovanyDokl: "ext:medusa-order:ord_123" },
    })
  })

  it("resolves with the created credit note's numeric id and its own external code", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(200, { winstrom: { success: true, results: [{ id: "555" }] } })
    const result = await new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    expect(result).toEqual({ id: "555", code: "ext:medusa-credit:ord_123:ref_1" })
  })

  it("does not attempt the link PUT when the create PUT fails, and throws its error as-is", async () => {
    mockFetchOnce(400, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "bad payload" }] }] },
    })
    await expect(
      new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    ).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 400,
      retryable: false,
      message: "bad payload",
    })
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1)
  })

  it("treats a 5xx on the create PUT as retryable", async () => {
    mockFetchOnce(500, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "boom" }] }] },
    })
    await expect(
      new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    ).rejects.toMatchObject({ name: "AbraFlexiApiError", status: 500, retryable: true })
  })

  it("wraps a non-retryable link-PUT failure with an 'orphaned credit note' message, preserving its status", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(400, {
      winstrom: {
        success: false,
        results: [{ id: "0", errors: [{ message: "already linked to another document" }] }],
      },
    })
    await expect(
      new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    ).rejects.toMatchObject({
      name: "AbraFlexiApiError",
      status: 400,
      retryable: false,
      message: expect.stringContaining(
        'credit note "ext:medusa-credit:ord_123:ref_1" (id "555") was created but linking it to invoice "ext:medusa-order:ord_123" failed: already linked to another document'
      ),
    })
  })

  it("wraps a retryable (5xx) link-PUT failure the same way, preserving retryable: true", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "555" }] } })
    mockFetchOnce(500, {
      winstrom: { success: false, results: [{ id: "0", errors: [{ message: "boom" }] }] },
    })
    await expect(
      new AbraFlexiClient(opts).createCreditNote(creditNotePayload)
    ).rejects.toMatchObject({ name: "AbraFlexiApiError", status: 500, retryable: true })
  })
})

describe("AbraFlexiClient.getInvoicePdf", () => {
  it("GETs /c/<company>/faktura-vydana/<id>.pdf with Basic auth and returns the bytes", async () => {
    const pdf = Buffer.from("%PDF-1.4 test")
    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.length),
    })
    const client = new AbraFlexiClient({ ...opts, fetchFn: fetchFn as unknown as typeof fetch })

    const result = await client.getInvoicePdf("42")

    expect(fetchFn).toHaveBeenCalledWith(
      "https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana/42.pdf",
      {
        method: "GET",
        headers: {
          Authorization: "Basic " + Buffer.from("winstrom:winstrom").toString("base64"),
          Accept: "application/pdf",
        },
        signal: expect.any(AbortSignal),
      }
    )
    expect(result.toString()).toBe("%PDF-1.4 test")
  })

  it("throws AbraFlexiApiError on a non-2xx response", async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })
    const client = new AbraFlexiClient({ ...opts, fetchFn: fetchFn as unknown as typeof fetch })

    await expect(client.getInvoicePdf("42")).rejects.toBeInstanceOf(AbraFlexiApiError)
  })
})

// The human-readable invoice number (e.g. KASA-0001/2026), for exports to the accountant.
describe("AbraFlexiClient.getInvoiceNumber", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  it("GETs the invoice's kod by reference", async () => {
    mockFetchOnce(200, { winstrom: { "faktura-vydana": [{ id: "88", kod: "KASA-0001/2026" }] } })
    const n = await new AbraFlexiClient(opts).getInvoiceNumber("ext:medusa-order:ord_1")
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(call[0]).toBe(
      "https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana/ext:medusa-order:ord_1.json?detail=custom:kod"
    )
    expect(call[1].method).toBe("GET")
    expect(n).toBe("KASA-0001/2026")
  })

  it("returns null when the invoice does not exist", async () => {
    mockFetchOnce(404, { winstrom: { success: false } })
    await expect(new AbraFlexiClient(opts).getInvoiceNumber("ext:x")).resolves.toBeNull()
  })

  it("throws a retryable error on a 5xx", async () => {
    mockFetchOnce(503, {})
    await expect(new AbraFlexiClient(opts).getInvoiceNumber("ext:x")).rejects.toMatchObject({
      retryable: true,
    })
  })
})

// Stall QR sales: the card's number is the invoice's variable symbol, so the bank statement pairs.
describe("AbraFlexiClient.createInvoice variable symbol", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  it("sends varSym only when a variable symbol is given", async () => {
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "1" }] } })
    mockFetchOnce(201, { winstrom: { success: true, results: [{ id: "2" }] } })
    const client = new AbraFlexiClient(opts)
    await client.createInvoice(payload)
    await client.createInvoice({ ...payload, variableSymbol: "900001" })
    const calls = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls
    const plain = JSON.parse(calls[0]![1].body).winstrom["faktura-vydana"]
    const qr = JSON.parse(calls[1]![1].body).winstrom["faktura-vydana"]
    expect("varSym" in plain).toBe(false)
    expect(qr.varSym).toBe("900001")
  })
})

// Paid = what ABRA says after the bank statement is paired (or a manual paid mark).
describe("AbraFlexiClient.getInvoicePaymentStatus", () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    mockFetchFn = null
  })

  it("GETs the invoice's stavUhrK by id", async () => {
    mockFetchOnce(200, {
      winstrom: { "faktura-vydana": [{ id: "48", stavUhrK: "stavUhr.uhrazeno" }] },
    })
    const s = await new AbraFlexiClient(opts).getInvoicePaymentStatus("48")
    const call = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    expect(call[0]).toBe(
      "https://demo.flexibee.eu:5434/c/demo_company/faktura-vydana/48.json?detail=custom:stavUhrK"
    )
    expect(call[1].method).toBe("GET")
    expect(s).toBe("paid")
  })

  it.each([
    ["stavUhr.uhrazeno", "paid"],
    ["stavUhr.uhrazenoRucne", "paid"],
    ["stavUhr.castUhr", "unpaid"],
    ["", "unpaid"],
    [undefined, "unpaid"],
  ])("maps stavUhrK %s to %s", async (stavUhrK, expected) => {
    mockFetchOnce(200, { winstrom: { "faktura-vydana": [{ id: "48", stavUhrK }] } })
    await expect(new AbraFlexiClient(opts).getInvoicePaymentStatus("48")).resolves.toBe(expected)
  })

  it("throws AbraFlexiApiError on a non-2xx response", async () => {
    mockFetchOnce(503, {})
    await expect(new AbraFlexiClient(opts).getInvoicePaymentStatus("48")).rejects.toBeInstanceOf(
      AbraFlexiApiError
    )
  })
})
