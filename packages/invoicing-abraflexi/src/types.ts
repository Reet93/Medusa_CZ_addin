import type { OrderDTO } from "@medusajs/framework/types"
export interface AbraFlexiCreditNotePolicyContext {
  readonly orderId: string
  readonly refundId: string
  readonly currencyCode: string
  readonly amount: unknown
  readonly triggeredBy: "order_canceled" | "payment_refunded"
}

export interface AbraFlexiOptions {
  /** e.g. "https://yourcompany.flexibee.eu" (cloud) or a self-hosted server URL, no trailing slash required */
  baseUrl: string
  /** company/evidence slug in the URL path, e.g. "yourcompany_s_r_o" */
  company: string
  username: string
  password: string
  /** Deadline per HTTP request, including consuming its body. Default 30 seconds. */
  requestTimeoutMs?: number
  /** default false — the business is currently "neplátce" (not VAT-registered) */
  vatPayer?: boolean
  /**
   * Invoice line name per shipping method name. Medusa stores shipping option names once
   * (often in English); unknown names are used as they are.
   */
  shippingLineNames?: Record<string, string>
  /**
   * Optional per-order invoice details: an Abra Flexi number series code (`rada`, e.g. "KASA")
   * and a document description (`popis`). Undefined fields keep Abra's defaults.
   */
  invoiceDocument?: (order: OrderDTO) =>
    | {
        series?: string
        description?: string
        /** `varSym`, e.g. the number a stall QR payment arrives with */
        variableSymbol?: string
        /**
         * false: never mark this order's invoice paid from Medusa (it is paid when the bank
         * statement is paired in Abra). Default true.
         */
        recordPayment?: boolean
      }
    | undefined
  /**
   * Optional host accounting gate. False leaves the refund uncredited and
   * unrecorded for later/manual handling. Errors stop the batch before API I/O.
   * Omitting this hook preserves the normal credit-note behavior.
   */
  creditNotePolicy?: ((context: AbraFlexiCreditNotePolicyContext) => boolean | Promise<boolean>) & {
    /** Atomically revalidate host policy and durably claim this document. False skips it. */
    claimDispatch?: (
      context: AbraFlexiCreditNotePolicyContext & { externalCode: string }
    ) => Promise<string | false>
    /** Called after bounded document I/O. Uncertain includes errors after a possible write. */
    settleDispatch?: (
      context: AbraFlexiCreditNotePolicyContext & {
        externalCode: string
        claimId: string
        outcome: "success" | "uncertain"
      }
    ) => Promise<void>
  }
}

export interface AbraFlexiCustomer {
  name: string
  street?: string
  city?: string
  postalCode?: string
  /** ISO 3166-1 alpha-2, upper-case, e.g. "CZ" */
  countryCode?: string
  ico?: string
  dic?: string
}

export interface AbraFlexiInvoiceLine {
  name: string
  quantity: number
  /** major units, net of VAT */
  unitPrice: number
  /** CZ_VAT_RATE_BASIC when the invoice is VAT-payer; undefined when it isn't */
  vatRate?: number
}

export interface AbraFlexiInvoicePayload {
  /** our idempotency key, sent to Abra Flexi as the record's external id (see AbraFlexiClient) */
  externalCode: string
  /** ISO 4217, upper-case, e.g. "CZK" */
  currency: string
  /** YYYY-MM-DD */
  issueDate: string
  /** YYYY-MM-DD */
  dueDate: string
  customer: AbraFlexiCustomer
  lines: AbraFlexiInvoiceLine[]
  vatPayer: boolean
  /** Abra Flexi number series code (`rada`); default series when unset */
  series?: string
  /** document description (`popis`) */
  description?: string
  /** variable symbol (`varSym`); Abra's default (the invoice number) when unset */
  variableSymbol?: string
}

export interface AbraFlexiInvoiceResult {
  id: string
  code: string
}

export interface AbraFlexiRecordPaymentPayload {
  /** matches AbraFlexiInvoicePayload.externalCode for the invoice being marked paid */
  invoiceExternalCode: string
}

export interface AbraFlexiRecordPaymentResult {
  id: string
}

export interface AbraFlexiCreditNotePayload extends AbraFlexiInvoicePayload {
  /**
   * externalCode of the original invoice this credit note corrects (the same
   * AbraFlexiInvoicePayload.externalCode / abraFlexiExternalCodeForOrder(orderId)
   * value createInvoice() already used for that invoice) -- sent as
   * vytvor-vazbu-dobropis.dobropisovanyDokl on the second (link) PUT.
   */
  originalInvoiceExternalCode: string
}

export interface AbraFlexiCreditNoteResult {
  id: string
  code: string
}

// The current CZ statutory basic VAT rate (zákon č. 235/2004 Sb., o dani z přidané
// hodnoty, §47), kept here for reference. Marker value only — never sent to Abra
// Flexi (which resolves the real percentage server-side from
// ABRA_FLEXI_VAT_RATE_CODE_BASIC's rate class); used here only to decide whether
// the basic rate applies to a line (line.vatRate != null in abra-flexi-client.ts's
// createInvoice gates only *whether* that rate-class code is attached, not what
// percentage it represents). Editing this number does not change what gets invoiced.
export const CZ_VAT_RATE_BASIC = 0.21

// Abra Flexi's rate-class code for the basic VAT rate (winstrom `typSzbDphK` field),
// verified against https://podpora.flexibee.eu/en/articles/3935269-order-fulfillment-in-json-format
export const ABRA_FLEXI_VAT_RATE_CODE_BASIC = "typSzbDph.dphZakl"

// Abra Flexi's manual-payment-status code (winstrom `stavUhrK` field on
// faktura-vydana), written directly on the invoice via the same
// faktura-vydana.json endpoint createInvoice() already uses. Chosen over
// creating a linked `banka` bank-movement record (also a valid, documented
// approach) because this business doesn't manage real bank/cash records in
// Abra Flexi yet -- see
// docs/superpowers/research/2026-09-06-abra-flexi-payment-api-verification.md
// for both options and why. Swapping to a `banka`-based implementation later
// only touches AbraFlexiClient.recordPayment's internals below, not the
// workflow that calls it.
//
// It is an enum value, sent as-is -- not a `code:` reference. Verified live against
// ABRA Flexi 2026.6.3 (2026-10-25): `code:stavUhr.uhrazenoRucne` and the earlier
// `stavUhr.paidRucne` are both rejected ("Stav úhrady lze jen odstranit nebo nastavit
// na 'stavUhr.uhrazenoRucne'"); the plain value is accepted and shows "Uhrazeno (ručně)".
export const ABRA_FLEXI_PAYMENT_STATUS_CODE_PAID_MANUALLY = "stavUhr.uhrazenoRucne"

// Abra Flexi's document-type code for a credit note (dobropis / opravný daňový
// doklad), written as `typDokl` on the same faktura-vydana.json endpoint
// createInvoice()/recordPayment() already use -- see
// docs/superpowers/research/2026-09-07-abra-flexi-credit-notes-api-verification.md
// Part 1. Not verified against a live instance whether this code exists by
// default in every Abra Flexi company (same caveat this package's README
// already carries for code:FAKTURA) -- confirm via
// pnpm --filter @medusa-cz/invoicing-abraflexi test:integration's live
// sandbox suite (Task 6) before relying on it in production.
export const ABRA_FLEXI_DOCUMENT_TYPE_CODE_CREDIT_NOTE = "DOBROPIS"

// Net payment terms applied to every issued invoice. Not specified by the design spec;
// 14 days is the common CZ B2C default. Revisit if the business needs per-order terms.
export const ABRA_FLEXI_DEFAULT_DUE_DAYS = 14
