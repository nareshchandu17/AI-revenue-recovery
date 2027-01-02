import { db } from "../../lib/db"
import { SeededRandom } from "../../../scripts/generator/seeded-random"
import type { EvaluationContext, EvaluationStrategy, StrategyDecision } from "./types"
import type { ProbabilityAssessment } from "../recovery/probability/types"
import { estimateProbabilities } from "../recovery/probability/estimator"
import { assessCustomerValue } from "../recovery/customer-value"

import { NoActionStrategy } from "./strategies/no-action"
import { NaiveStrategy } from "./strategies/naive"
import { AiEconomicGateStrategy } from "./strategies/ai-economic-gate"

export interface EvaluationOptions {
  seed: number
  sampleSize: number
}

const STRATEGIES: EvaluationStrategy[] = [
  new NoActionStrategy(),
  new NaiveStrategy(),
  new AiEconomicGateStrategy()
]

export async function runEvaluation(options: EvaluationOptions) {
  const { seed, sampleSize } = options
  const r = new SeededRandom(seed)
  
  // 1. Create Run Record
  const run = await db.evaluationRun.create({
    data: {
      datasetSeed: seed,
      sampleSize,
      datasetVersion: "1.0.0",
      modelVersion: "1.0.0",
      economicModelVersion: "1.0.0"
    }
  })

  // 2. Fetch dataset deterministically (e.g., using predictable sorting and taking sampleSize)
  // We want a mix of cases that have probability estimates
  const cases = await db.recoveryCase.findMany({
    orderBy: { createdAt: "desc" },
    take: sampleSize,
    include: {
      probabilityEstimates: true,
      recoveryAttempts: { select: { id: true } },
      payment: {
        include: { customer: true }
      }
    }
  })

  // 3. Process each case
  for (const c of cases) {
    if (!c.payment?.customerId) continue

    // Compute shared context (CLV etc)
    let customerTier: "low" | "normal" | "high" | "very_high" = "normal"
    try {
      const cv = await assessCustomerValue(c.payment.customerId, c.merchantId)
      customerTier = cv.percentile.tier as "low" | "normal" | "high" | "very_high"
    } catch {
      // ignore
    }

    // Build probability assessment
    let probabilityAssessment: ProbabilityAssessment
    const baselineEst = c.probabilityEstimates.find(pe => pe.isBaseline)
    const interventionEsts = c.probabilityEstimates.filter(pe => !pe.isBaseline)
    
    if (baselineEst && interventionEsts.length > 0) {
      probabilityAssessment = {
        recoveryCaseId: c.id,
        computedAt: new Date().toISOString(),
        baseline: {
          action: "no_action",
          probability: baselineEst.probability,
          confidence: baselineEst.confidence,
          factors: [],
          modelVersion: baselineEst.modelVersion
        },
        interventions: interventionEsts.map(ie => ({
          action: ie.action,
          probability: ie.probability,
          confidence: ie.confidence,
          factors: [],
          modelVersion: ie.modelVersion
        })),
        modelVersion: baselineEst.modelVersion
      }
    } else {
      // Use the real deterministic production probability estimator
      const ageHours = Math.max(
        0,
        (Date.now() - c.detectedAt.getTime()) / (1000 * 60 * 60)
      )
      probabilityAssessment = estimateProbabilities(c.id, {
        amountAtRisk: c.amountAtRisk,
        category: c.category,
        priority: c.priority,
        ageHours,
        existingRecoveryScore: Math.round((c.recoveryProbability ?? 0.5) * 100),
        customerSuccessRate: 0.5,
        customerSuccessfulPayments: 1,
        customerFailedPayments: 1,
        customerHistoricalSpend: c.amountAtRisk,
        customerAvgTransactionValue: c.amountAtRisk,
        customerLastSuccessHoursAgo: null,
        customerValueWeight:
          customerTier === "very_high"
            ? 1.5
            : customerTier === "high"
              ? 1.25
              : customerTier === "low"
                ? 0.75
                : 1.0,
        failureCode: c.payment?.failureCode ?? "",
        failureReason: c.payment?.failureReason ?? "",
        paymentMethod: c.payment?.method ?? null,
        previousAttemptCount: c.recoveryAttempts?.length ?? 0,
        previousAttemptActions: [],
        previousAttemptSuccessCount: 0,
      })
    }

    const context: EvaluationContext = {
      caseRecord: c,
      amountAtRisk: c.amountAtRisk,
      probabilityAssessment,
      customerTier,
      discountPercents: { offer_discount: 10 }, // synthetic 10% discount assumption
      costContext: {
        failureCode: c.payment?.failureCode ?? null,
        previousAttemptCount: c.recoveryAttempts?.length ?? 0,
        doNotContact: c.payment?.customer?.doNotContact ?? false,
      },
      seedBase: r.int(1, 999999)
    }

    // Create Result Record
    const resultRecord = await db.evaluationResult.create({
      data: {
        evaluationRunId: run.id,
        recoveryCaseId: c.id,
        amountAtRisk: c.amountAtRisk
      }
    })

    // 4. Evaluate each strategy
    for (const strategy of STRATEGIES) {
      const decision = await strategy.evaluate(context)
      
      // 5. Simulate Outcome using common random numbers (context.seedBase)
      // so differences reflect strategy decisions rather than RNG luck.
      const simRandom = new SeededRandom(context.seedBase)
      
      let trueProbability = probabilityAssessment.baseline.probability
      if (decision.action !== "no_action") {
        const est = probabilityAssessment.interventions.find(ie => ie.action === decision.action)
        if (est) {
          trueProbability = est.probability
        }
      }

      const roll = simRandom.next()
      const isSuccess = roll <= trueProbability
      
      // Assume a successful recovery recovers a deterministic portion of the amount at risk
      const simulatedRecoveredAmount = isSuccess ? Math.round(c.amountAtRisk * simRandom.float(0.8, 1.0)) : 0
      
      // Consider an action unnecessary if baseline (no_action) would have succeeded anyway.
      const baselineSimRandom = new SeededRandom(context.seedBase)
      const baselineRoll = baselineSimRandom.next()
      const baselineWouldSucceed = baselineRoll <= probabilityAssessment.baseline.probability
      
      const isUnnecessary = decision.action !== "no_action" && baselineWouldSucceed

      await db.strategyResult.create({
        data: {
          evaluationResultId: resultRecord.id,
          strategyName: strategy.name,
          action: decision.action,
          expectedRecovery: decision.expectedRecovery,
          expectedIncrementalRecovery: decision.expectedIncrementalRecovery,
          interventionCost: decision.interventionCost,
          incentiveCost: decision.incentiveCost,
          netExpectedValue: decision.netExpectedValue,
          economicDecision: decision.economicDecision,
          simulatedRecoveredAmount,
          isUnnecessary
        }
      })
    }
  }

  // 6. Mark complete
  const completedRun = await db.evaluationRun.update({
    where: { id: run.id },
    data: { completedAt: new Date() },
    include: {
      results: {
        include: {
          strategyResults: true
        }
      }
    }
  })

  return completedRun
}
