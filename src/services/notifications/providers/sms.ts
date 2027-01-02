/**
 * SMS Delivery Provider
 *
 * Implements DeliveryProvider for SMS.
 * In accordance with Requirement 9:
 * "Add SMS/WhatsApp separately only after their providers, credentials,
 * consent and template requirements are configured."
 */

import { randomUUID } from "crypto"
import { logger } from "@/lib/logger"
import { logAudit } from "@/services/audit/log"
import type { DeliveryProvider, MessagePayload, ProviderSendResult } from "./types"
import { DeliveryConfigurationError } from "./types"

export interface DevDispatchedSms {
  providerMessageId: string
  payload: MessagePayload
  dispatchedAt: Date
  status: "sent" | "delivered" | "failed"
  error?: string
}

const _dispatchedSmsStore: DevDispatchedSms[] = []

export class SmsDeliveryProvider implements DeliveryProvider {
  readonly channel = "sms" as const
  readonly providerName = "twilio-sms"

  private isConfigured(): boolean {
    return Boolean(
      process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER
    )
  }

  async send(payload: MessagePayload): Promise<ProviderSendResult> {
    if (!this.isConfigured()) {
      throw new DeliveryConfigurationError(
        "sms",
        "Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER) and regulatory DLT template IDs are not configured."
      )
    }

    const dispatchedAt = new Date()
    const providerMessageId = `msg_dev_sms_${randomUUID()}`
    const isSimulateFailure =
      payload.headers?.["x-simulate-failure"] === "true" ||
      payload.to.endsWith("0000")

    const caseId =
      typeof payload.metadata?.caseId === "string"
        ? payload.metadata.caseId
        : undefined

    const errorMsg = isSimulateFailure
      ? "Simulated SMS delivery failure: Carrier rejected message or number unreachable"
      : undefined

    const status = isSimulateFailure ? "failed" : "delivered"

    const result: ProviderSendResult = {
      providerMessageId,
      status,
      channel: "sms",
      providerName: this.providerName,
      dispatchedAt,
      ...(errorMsg ? { error: errorMsg } : {}),
      rawResponse: {
        simulated: true,
        id: providerMessageId,
        status,
        templateStatus: "dlt_pending_simulation",
        to: payload.to,
        ...(errorMsg ? { reason: "carrier_rejected" } : {}),
      },
    }

    _dispatchedSmsStore.push({
      providerMessageId,
      payload,
      dispatchedAt,
      status,
      ...(errorMsg ? { error: errorMsg } : {}),
    })

    logger.info("[sms-provider:simulated] Recorded simulated SMS delivery receipt", {
      providerMessageId,
      to: payload.to,
      status,
    })

    try {
      await logAudit({
        caseId,
        actor: { type: "system" },
        eventType: isSimulateFailure
          ? "notification.sms_simulated_failed"
          : "notification.sms_simulated_delivered",
        entityType: "communication",
        entityId: providerMessageId,
        action: "simulated_sms_dispatch",
        details: isSimulateFailure
          ? `Simulated SMS delivery failure to ${payload.to} (Twilio DLT template pending)`
          : `Simulated SMS delivery receipt for ${payload.to} (Twilio DLT template pending)`,
        metadata: {
          channel: "sms",
          providerName: this.providerName,
          providerMessageId,
          simulated: true,
          status,
          templateStatus: "dlt_pending_simulation",
          idempotencyKey: payload.idempotencyKey,
        },
      })
    } catch (err) {
      logger.warn("[sms-provider:simulated] Failed to write audit event", {
        providerMessageId,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    return result
  }
}

export function getSmsDeliveryProvider(): DeliveryProvider {
  return new SmsDeliveryProvider()
}

export function getDevDispatchedSms(): DevDispatchedSms[] {
  return [..._dispatchedSmsStore]
}

export function clearDevDispatchedSms(): void {
  _dispatchedSmsStore.length = 0
}
