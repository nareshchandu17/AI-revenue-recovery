/**
 * WhatsApp Delivery Provider
 *
 * Implements DeliveryProvider for WhatsApp.
 * In accordance with Requirement 9:
 * "Add SMS/WhatsApp separately only after their providers, credentials,
 * consent and template requirements are configured."
 */

import { randomUUID } from "crypto"
import { logger } from "@/lib/logger"
import { logAudit } from "@/services/audit/log"
import type { DeliveryProvider, MessagePayload, ProviderSendResult } from "./types"
import { DeliveryConfigurationError } from "./types"

export interface DevDispatchedWhatsApp {
  providerMessageId: string
  payload: MessagePayload
  dispatchedAt: Date
  status: "sent" | "delivered" | "failed"
  error?: string
}

const _dispatchedWhatsAppStore: DevDispatchedWhatsApp[] = []

export class WhatsAppDeliveryProvider implements DeliveryProvider {
  readonly channel = "whatsapp" as const
  readonly providerName = "meta-whatsapp-business"

  private isConfigured(): boolean {
    return Boolean(
      process.env.WHATSAPP_API_TOKEN &&
      process.env.WHATSAPP_PHONE_NUMBER_ID &&
      process.env.WHATSAPP_BUSINESS_ACCOUNT_ID
    )
  }

  async send(payload: MessagePayload): Promise<ProviderSendResult> {
    if (!this.isConfigured()) {
      throw new DeliveryConfigurationError(
        "whatsapp",
        "Meta WhatsApp Business API credentials (WHATSAPP_API_TOKEN, WHATSAPP_PHONE_NUMBER_ID) and approved HSM templates are not configured."
      )
    }

    const dispatchedAt = new Date()
    const providerMessageId = `msg_dev_whatsapp_${randomUUID()}`
    const isSimulateFailure =
      payload.headers?.["x-simulate-failure"] === "true" ||
      payload.to.endsWith("0000")

    const caseId =
      typeof payload.metadata?.caseId === "string"
        ? payload.metadata.caseId
        : undefined

    const errorMsg = isSimulateFailure
      ? "Simulated WhatsApp delivery failure: Recipient opted out or HSM template rejected"
      : undefined

    const status = isSimulateFailure ? "failed" : "delivered"

    const result: ProviderSendResult = {
      providerMessageId,
      status,
      channel: "whatsapp",
      providerName: this.providerName,
      dispatchedAt,
      ...(errorMsg ? { error: errorMsg } : {}),
      rawResponse: {
        simulated: true,
        id: providerMessageId,
        status,
        templateStatus: "hsm_pending_simulation",
        to: payload.to,
        ...(errorMsg ? { reason: "hsm_rejected" } : {}),
      },
    }

    _dispatchedWhatsAppStore.push({
      providerMessageId,
      payload,
      dispatchedAt,
      status,
      ...(errorMsg ? { error: errorMsg } : {}),
    })

    logger.info("[whatsapp-provider:simulated] Recorded simulated WhatsApp delivery receipt", {
      providerMessageId,
      to: payload.to,
      status,
    })

    try {
      await logAudit({
        caseId,
        actor: { type: "system" },
        eventType: isSimulateFailure
          ? "notification.whatsapp_simulated_failed"
          : "notification.whatsapp_simulated_delivered",
        entityType: "communication",
        entityId: providerMessageId,
        action: "simulated_whatsapp_dispatch",
        details: isSimulateFailure
          ? `Simulated WhatsApp delivery failure to ${payload.to} (Meta HSM template pending)`
          : `Simulated WhatsApp delivery receipt for ${payload.to} (Meta HSM template pending)`,
        metadata: {
          channel: "whatsapp",
          providerName: this.providerName,
          providerMessageId,
          simulated: true,
          status,
          templateStatus: "hsm_pending_simulation",
          idempotencyKey: payload.idempotencyKey,
        },
      })
    } catch (err) {
      logger.warn("[whatsapp-provider:simulated] Failed to write audit event", {
        providerMessageId,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    return result
  }
}

export function getWhatsAppDeliveryProvider(): DeliveryProvider {
  return new WhatsAppDeliveryProvider()
}

export function getDevDispatchedWhatsApp(): DevDispatchedWhatsApp[] {
  return [..._dispatchedWhatsAppStore]
}

export function clearDevDispatchedWhatsApp(): void {
  _dispatchedWhatsAppStore.length = 0
}
