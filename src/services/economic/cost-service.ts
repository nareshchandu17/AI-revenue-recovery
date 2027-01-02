import type { AgentAction } from "../recovery/agent/types"
import type { InterventionCost } from "./types"

export const COST_MODEL_VERSION = "2.0.0"

// Base explicit execution costs in paise (100 paise = 1 INR)
const SYNTHETIC_COSTS: Record<AgentAction, number> = {
  payment_link: 200,          // ₹2.00 — SMS/email delivery + link generation
  send_reminder: 100,         // ₹1.00 — email/SMS blended cost
  offer_discount: 200,        // ₹2.00 — delivery cost (discount calculated separately)
  retry_payment: 50,          // ₹0.50 — base API/processing cost
  update_payment_method: 150, // ₹1.50 — outreach + checkout friction cost
  escalate_to_merchant: 2500, // ₹25.00 — human merchant/support ops cost
  no_action: 0,
}

/**
 * Failure codes where blind retries trigger card-network penalties,
 * issuer friction, or guaranteed repeated declines.
 */
const HARD_DECLINE_CODES = new Set([
  "EXPIRED_CARD",
  "INVALID_CARD",
  "STOLEN_CARD",
  "LOST_CARD",
  "DO_NOT_HONOR",
  "FRAUD",
  "INVALID_VPA",
  "PERMANENT_DECLINE",
  "AUTHENTICATION_FAILED",
  "INSUFFICIENT_FUNDS",
  "CARD_DECLINED",
])

/** Actions that contact the customer or charge their payment instrument. */
const OUTBOUND_CONTACT_ACTIONS = new Set<AgentAction>([
  "payment_link",
  "send_reminder",
  "offer_discount",
  "update_payment_method",
  "retry_payment",
])

// Failure & risk cost constants (in paise)
const GATEWAY_RETRY_FEE_PAISE = 250          // ₹2.50 per retry attempt when failure context is known
const HARD_DECLINE_PENALTY_PAISE = 1500      // ₹15.00 card-network/issuer penalty on hard declines
const DND_COMPLIANCE_PENALTY_PAISE = 50000   // ₹500.00 regulatory/consent violation risk
const CHURN_SUPPORT_COST_PER_RETRY_PAISE = 500 // ₹5.00 per prior failed attempt

export interface CostContext {
  /** Failure code from payment processor (e.g. EXPIRED_CARD, INSUFFICIENT_FUNDS) */
  failureCode?: string | null
  /** Number of prior recovery attempts already made on this case */
  previousAttemptCount?: number
  /** Whether customer has DND / opted out of outreach */
  doNotContact?: boolean
}

export interface GetCostParams extends CostContext {
  action: AgentAction
  amountAtRisk: number
  discountPercent?: number | null
}

/**
 * Calculates the explicit intervention cost, dynamic failure/risk penalties,
 * and any incentive/discount cost.
 */
export function calculateInterventionCosts(params: GetCostParams): {
  interventionCost: InterventionCost
  incentiveCost: number
} {
  const {
    action,
    amountAtRisk,
    discountPercent,
    failureCode,
    previousAttemptCount = 0,
    doNotContact = false,
  } = params

  // 1. Base execution cost
  const baseCost = SYNTHETIC_COSTS[action] ?? 0
  let dynamicPenalty = 0

  if (action !== "no_action") {
    // 1a. Gateway retry fee (applies to retries when evaluating with payment context)
    if (action === "retry_payment" && failureCode !== undefined) {
      dynamicPenalty += GATEWAY_RETRY_FEE_PAISE
    }

    // 1b. Card-network hard-decline penalty for retrying non-retryable failures
    if (action === "retry_payment" && failureCode) {
      const normalized = failureCode.toUpperCase()
      if (HARD_DECLINE_CODES.has(normalized)) {
        dynamicPenalty += HARD_DECLINE_PENALTY_PAISE
      }
    }

    // 1c. DND / consent violation penalty for outbound contact actions
    if (doNotContact && OUTBOUND_CONTACT_ACTIONS.has(action)) {
      dynamicPenalty += DND_COMPLIANCE_PENALTY_PAISE
    }

    // 1d. Support / churn cost on repeated failed attempts
    if (previousAttemptCount > 0) {
      dynamicPenalty += previousAttemptCount * CHURN_SUPPORT_COST_PER_RETRY_PAISE
    }
  }

  const monetaryCost = baseCost + dynamicPenalty
  const interventionCost: InterventionCost = {
    monetaryCost,
    costType: dynamicPenalty > 0 ? "mixed" : "fixed",
    confidence: "high",
    version: COST_MODEL_VERSION,
  }

  // 2. Incentive cost (e.g., discount value)
  let incentiveCost = 0
  if (action === "offer_discount" && discountPercent) {
    incentiveCost = Math.floor(amountAtRisk * (discountPercent / 100))
  }

  return {
    interventionCost,
    incentiveCost,
  }
}
