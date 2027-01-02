import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import type { AdvisoryConvergenceVerdict } from '../src/scripts/advisory-convergence.mts';
import type { AdvisoryWaitStateReport } from '../src/scripts/advisory-wait-state.mts';
import type { BranchConflictResult } from '../src/scripts/branch-conflict-state.mts';
import type {
  DiscoverIncompleteReport,
  RoadmapGraphUnionReport,
} from '../src/scripts/discover-roadmap-graph.mts';
import type { DispositionReport } from '../src/scripts/disposition-non-review-notices.mts';
import type { IddMergeExecuteVerdict } from '../src/scripts/idd-merge-execute.mts';
import type { IddRoadmapAuditExecuteVerdict } from '../src/scripts/idd-roadmap-audit-execute.mts';
import type { WorkerReport } from '../src/scripts/idd-worker-report.mts';
import type { UserGlobalPolicyDocument } from '../src/scripts/layered-policy.mts';
import type {
  OnboardingHearingCatalog,
  OnboardingHearingTranscript,
} from '../src/scripts/onboarding-hearing.mts';
import type { PostIddMarkerResult } from '../src/scripts/post-idd-marker.mts';
import type { PreMergeReadinessReport } from '../src/scripts/pre-merge-readiness.mts';
import type {
  LiveStatusDigestFields,
  ParsedClaimMarker,
  ParsedForcedHandoffMarker,
  ParsedLocalValidationEvidence,
  ParsedProviderOutageDeclaration,
  ParsedProviderOutagePark,
} from '../src/scripts/protocol-helpers.mts';
import type { ProviderHealthReport } from '../src/scripts/provider-health.mts';
import type { ProvisionalDecisionCommandResult } from '../src/scripts/provisional-decision.mts';
import type { ProvisionalDecisionRecord } from '../src/scripts/provisional-decision-state.mts';
import {
  type CatalogSchemaFile,
  SCHEMA_OUTPUT_COVERAGE,
  SCHEMA_TYPE_CATALOG,
} from '../src/scripts/repository-schema-audit.mts';
import type { ResolveReviewThreadReport } from '../src/scripts/resolve-review-thread.mts';
import type { StalledSessionQuietCheckReport } from '../src/scripts/stalled-session-quiet-check.mts';
import type {
  TokenCostEvent,
  TokenCostSample,
  TokenCostSnapshot,
} from '../src/scripts/token-cost-core.mts';
import type { TrialMergeAuditResult } from '../src/scripts/trial-merge-audit.mts';
import {
  checkSchemaKeywords,
  loadJson,
  validate,
  validatePhaseGraph,
} from '../src/scripts/validate-schemas.mts';

// ---------------------------------------------------------------------------
// Schema ⇄ exported-type reconciliation (#874).
//
// Every JSON Schema shipped in schemas/*.schema.json is reconciled with
// the TypeScript type that describes the same document at runtime:
//
//   1. SCHEMA_TYPE_CATALOG (src/scripts/repository-schema-audit.mts, #3751)
//      is the single source of truth for the schema-file ⇄ exported-type ⇄
//      owning-module mapping, joined below with this file's test-only keys
//      and fixtures. A schema file on disk that is missing from the catalog
//      fails SCHEMA-TYPE-CATALOG in `audit-docs --check`.
//   2. Each entry carries a canonical fixture declared `satisfies` the
//      exported type (compile-time side) and validated against the
//      schema by the dependency-free validator from validate-schemas.mts
//      (runtime side).
//   3. Each entry carries an explicit top-level key list checked both
//      ways: at compile time the list must cover `keyof` the exported
//      type (see exhaustivenessWitnesses), and at runtime the list must
//      equal the schema's top-level `properties` keys, with `required`
//      a subset. Adding a field on either side alone fails the suite.
//
// Pinned-discrepancy mechanism (`knownKeywordGaps` / `knownValidationGaps`):
// when a mapped schema uses a construct the in-repo validator does not
// support, its expected checkSchemaKeywords / validate() output is pinned on
// its entry so the gap breaks loudly if either side changes. There are
// currently no pinned gaps: the validator supports every construct the mapped
// schemas use — `format: "uri"` and union `type: ["string", "null"]` (both
// exercised by stalled-session-quiet-check) are recognized.
//
// Depth limit: parity is asserted for top-level `properties` keys only;
// nested object shapes are covered by the fixture + `satisfies` pair.
// Optionality limit: parity compares key NAMES, not requiredness — a
// schema-required field whose type-side counterpart is optional is not
// flagged here; the runtime fixture validation partially compensates.
// ---------------------------------------------------------------------------

/** Structural view of a loaded JSON Schema document. */
interface SchemaObject {
  required?: readonly string[];
  properties?: Record<string, unknown>;
}

/** The test-only half of a reconciliation row, keyed by schema file. */
interface SchemaTestData {
  /** Top-level keys shared by the schema and the exported type. */
  readonly keys: readonly string[];
  /** Pinned checkSchemaKeywords output for validator-unsupported keywords. */
  readonly knownKeywordGaps?: readonly string[];
  /** Pinned validate() errors for validator-unsupported constructs. */
  readonly knownValidationGaps?: readonly string[];
  /** Canonical fixture, declared `satisfies` the exported type. */
  readonly fixture: Record<string, unknown>;
}

/** One row of the schema ⇄ type ⇄ module reconciliation table. */
interface SchemaTypeMapping {
  /** Schema file name inside schemas/. */
  readonly schemaFile: string;
  /** Exported TypeScript type the schema corresponds to. */
  readonly exportedType: string;
  /** Module that owns (exports or consumes) the document shape. */
  readonly owningModule: string;
  /** Top-level keys shared by the schema and the exported type. */
  readonly keys: readonly string[];
  /** Pinned checkSchemaKeywords output for validator-unsupported keywords. */
  readonly knownKeywordGaps?: readonly string[];
  /** Pinned validate() errors for validator-unsupported constructs. */
  readonly knownValidationGaps?: readonly string[];
  /** Canonical fixture, declared `satisfies` the exported type. */
  readonly fixture: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Test-local types for schemas without a runtime type.
// ---------------------------------------------------------------------------

/**
 * Phase-graph document shape (schemas/phase-graph.schema.json).
 *
 * The schema describes the static schemas/phase-graph.json data file;
 * no runtime module materializes this document as a typed value
 * (phase-id-resolver.mts carries its own hard-coded ID list and
 * validate-schemas.mts checks the graph structurally), so the type is
 * defined here from the schema.
 */
interface PhaseGraphDocument {
  version: string;
  nodes: readonly { id: string; next: readonly string[] }[];
}

/**
 * Issue-authoring draft-review input shape
 * (schemas/issue-authoring-review-input.schema.json).
 *
 * The payload the issue-authoring caller writes to the configured
 * `issueAuthoring.adversarialReview.delegate.command`'s stdin. No helper
 * builds it (the caller composes it and the resolver never invokes the
 * command), so no runtime module owns a type and it is defined here from
 * the schema.
 */
interface IssueAuthoringReviewInput {
  title: string;
  body: string;
  packet: {
    goal: string;
    constraints: readonly string[];
    evidence: readonly string[];
    relationships: readonly string[];
    checklist: readonly string[];
  };
}

interface DistributionComponent {
  location: string;
  provenance: {
    kind: 'checkout' | 'archive';
    commit: string;
  };
  files: {
    path: string;
    sha256: string;
  }[];
  digest: string;
}

interface DistributionManifest {
  schemaVersion: 1;
  sourceCommit: string;
  components: {
    instructions: DistributionComponent;
    skillBundles: {
      'issue-authoring': DistributionComponent;
      'idd-spec-audit': DistributionComponent;
    };
    helper: DistributionComponent & {
      invocation: {
        command: string;
        argv: string[];
      };
    };
  };
}

interface DistributionSelection {
  schemaVersion: 1;
  repository: string | null;
  session: { id: string; binding: 'bound' | 'unbound' };
  verdict:
    | 'coherent-candidate'
    | 'distinct-builds'
    | 'not-verified-usable'
    | 'pin-preserved'
    | 'session-bound'
    | 'migration-required'
    | 'preparation-missing';
  selected: {
    sourceCommit: string;
    components: DistributionManifest['components'];
  } | null;
  previousVerifiedSet: {
    sourceCommit: string;
    components: DistributionManifest['components'];
  } | null;
  packageVersion: string | null;
  preparation: 'prepared' | 'preparation-missing' | 'not-applicable';
  compatibility: 'compatible' | 'incompatible' | 'unknown';
  source:
    | 'repository-pin'
    | 'repository-local'
    | 'global-current'
    | 'installed-bundle'
    | 'legacy-receipt'
    | 'unknown';
  recovery: 'none' | 'prepare' | 'migrate' | 'reselect';
  receipt: {
    status: 'verified' | 'absent' | 'unsupported-legacy' | 'conflict';
  };
  cause?: { code: string; paths?: string[] };
  mutation: 'none';
}

type ApprovalActorPolicy =
  | 'owners-and-maintainers-only'
  | 'all-write-permission-actors';
type ForcedHandoffMode = 'disabled' | 'human-gated';
interface ForcedHandoffConfig {
  mode?: ForcedHandoffMode;
  authorityPolicy?: ApprovalActorPolicy;
}
interface CheckSelectorConfig {
  selector: string;
  matchMode?: 'exact' | 'glob';
}

type MergePolicyValue =
  | 'fully_autonomous_merge'
  | 'human_merge'
  | 'separate_merge_agent';

type MergePolicyByTier = {
  frontier: MergePolicyValue;
  'middle-tier': MergePolicyValue;
  lightweight: MergePolicyValue;
};

/**
 * Policy config file shape (schemas/policy.schema.json).
 *
 * The runtime intentionally has no complete type for this document:
 * policy-helpers.mts treats the adopter-controlled file as untrusted
 * input (`normalizePolicyConfig(config: unknown)`) and its private
 * RawConfig view covers only the namespaces that helper consumes. This
 * type is therefore defined here from the schema. The schema's `^x-`
 * patternProperties extension keys are not modelled (template-literal
 * index keys would make the key-parity witness vacuous).
 */
interface PolicyConfigFile {
  $schema?: string;
  iddVersion: string;
  markerPrefix: string;
  developmentBranch?: string;
  provider?: 'github' | 'gitlab' | 'bitbucket';
  mergePolicy: MergePolicyValue | MergePolicyByTier;
  mergePolicyAck?: MergePolicyValue | MergePolicyByTier;
  reviewPolicy:
    | 'copilot-advisory'
    | 'human-required'
    | 'no-advisory'
    | 'external-bot'
    | 'quiet-window';
  threadResolutionPolicy:
    | 'fast-agent-resolve'
    | 'hybrid-reviewer-ack'
    | 'strict-reviewer-resolve';
  authoringLanguage?: string;
  claimTiming: { staleAge: string; heartbeatInterval: string };
  trustedMarkerActors: readonly string[];
  advisoryBotLogins?: readonly string[];
  workshop?: { exampleRepository?: string };
  commands: {
    'install-deps': string;
    'fix-validate': string;
    'pre-push-validate': string;
    'post-fix-validate': string;
    'pre-push-validate-windows'?: string;
  };
  helperRuntime?: {
    profile:
      | 'package-manager'
      | 'vendored-node'
      | 'ephemeral-npx'
      | 'instructions-only'
      | 'user-global';
  };
  issueScope?: 'roadmap' | 'roadmap-first' | 'orphan-first';
  instructionsSource?: 'distribution' | 'repository-local';
  orphanFirstPolicy?: 'none' | 'maintainer-approved' | 'public-disabled';
  skipIssueAuthorApprovalGate?: boolean;
  standingApprovals?: {
    budgetRaise?: { enabled?: boolean; maxRaisePct?: number };
    split?: { enabled?: boolean; maxCandidateFiles?: number };
    release?: { enabled?: boolean; requireChecklistPass?: true };
  };
  autoDecide?: {
    decisionIssue?: { enabled?: boolean };
    runtimeQuestion?: { enabled?: boolean };
    authoringChoice?: { enabled?: boolean };
    worktreeRemnant?: { enabled?: boolean; quietWindow?: string };
    b1Leftover?: { enabled?: boolean };
    maxPendingConfirmations?: number;
    maxDecisionsPerClaim?: number;
    confirmationLabelName?: string;
  };
  dangerouslyAutoDecide?: boolean;
  critiqueLoopProfile?: string;
  mergeHandoffActor?: string;
  externalAdvisoryBot?: string;
  maintainerApprovalActorPolicy?: ApprovalActorPolicy;
  maintainerApprovalActors?: readonly string[];
  stallRecovery?: { quietWindow?: string };
  forcedHandoff?: ForcedHandoffConfig;
  'forced-handoff'?: ForcedHandoffConfig;
  forcedHandoffMode?: ForcedHandoffMode;
  'forced-handoff-mode'?: ForcedHandoffMode;
  forcedHandoffAuthority?: ApprovalActorPolicy;
  'forced-handoff-authority'?: ApprovalActorPolicy;
  markerTrust?: { allowCollaboratorMarkers?: boolean };
  markerTrustAllowCollaboratorMarkers?: boolean;
  allowCollaboratorMarkers?: boolean;
  advisoryWait?: {
    convergenceScope?: 'all-prs' | 'idd-claimed';
    requestCap?: number;
    pendingWindow?: string;
    settledWindow?: string;
    pollInterval?: string;
    capExhaustedRoute?: 'phase-specific' | 'hold';
  };
  reviewWait?: {
    quietWindow?: string;
    requestReviewers?: readonly string[];
    expectedReviewers?: readonly string[];
  };
  advisoryConvergence?: {
    copilotReviewPollInterval?: string;
    copilotReviewPollMaxWait?: string;
  };
  ciWait?: {
    runningTimeout?: string;
    generationTimeout?: string;
    rerunPolicy?: 'rerun-once' | 'hold';
  };
  ciGate?: {
    externalChecks?: {
      advisory?: readonly CheckSelectorConfig[];
      waivable?: readonly CheckSelectorConfig[];
    };
    externalCheckWaivers?: {
      mode?: 'disabled' | 'maintainer-authorized';
      authorityPolicy?: ApprovalActorPolicy;
      maxValidity?: string;
    };
    trustEmptyProtectionReads?: boolean;
    trustSourcePinnedRequiredChecks?: boolean;
    allowNoRequiredChecksInGlobalOnly?: boolean;
    cancelTolerantChecks?: string[];
    substituteRequiredChecks?: string[];
  };
  discover?: {
    activeClaimPreScanBatchSize?: number;
    selectionDesync?: 'off' | 'session-offset';
    legacyRoots?: readonly number[];
  };
  orchestrator?: {
    maxWorkers?: number;
    hostLoadClearStreak?: number;
    hostLoadWaitCeiling?: string;
  };
  claim?: { verifySettleDelay?: string };
  critiqueLoop?: {
    cPhaseLowSeveritySkipAfter?: number;
    e10NoProgressHoldAfter?: number;
    e10MaxPasses?: number;
    deferAfterRounds?: number;
    deferByUrgency?: 'off' | 'low' | 'low-and-medium' | 'severity-tiered';
    triageRecord?: 'off' | 'record' | 'enforce';
    deferRelaxAtRounds?: readonly number[];
    deferNeedsDecision?: 'on' | 'off';
    subagentWaitCeiling?: string;
    delegate?: {
      command: string;
      mode?: 'fallback' | 'combined' | 'on-success' | 'never';
    } | null;
    telemetryHook?: { command: string } | null;
  };
  reviewEscalation?: {
    changesRequestedFirstEscalation?: string;
    changesRequestedSecondEscalation?: string;
  };
  approvalSignals?: {
    readyLabelName?: string;
    labelFreshnessMode?: 'presence-only' | 'event-freshness';
  };
  issueAuthoring?: {
    maxClarificationRounds?: number;
    authoringLabelName?: string;
    authoringStaleAge?: string;
    heartbeatCoalesceWindow?: string;
    journalIssue?: string;
    adversarialReview?: {
      waitCeiling?: string;
      delegate?: {
        command: string;
        mode?: 'fallback' | 'combined' | 'on-success' | 'never';
      } | null;
    };
  };
  autopilotSuitability?: {
    floor?: 1 | 2 | 3 | 4 | 5;
    enabled?: boolean;
    effortL?: 'allow' | 'refuse';
  };
  worktreeGuard?: { enabled?: boolean; branchPatterns?: readonly string[] };
  upstreamEscalation?: { enabled?: boolean };
  labels?: {
    roadmapLabelName?: string;
    blockedByHumanLabelName?: string;
    needsDecisionLabelName?: string;
    authoringOnlyLabelName?: string;
    untrustedLabelerLogins?: readonly string[];
  };
  mergeGate?: {
    soloCodeownerAdminFallback?: 'auto-admin-retry' | 'hold-and-report';
  };
  providerOutage?: {
    declarationTarget?: number;
    maxValidity?: string;
    maxParkedChanges?: number;
  };
  localValidationEvidence?: {
    maxAge?: string;
  };
  providerHealth?: {
    minCorroboratingPrs?: number;
    samplingWindow?: string;
  };
  githubApi?: {
    telemetry?: {
      enabled?: boolean;
      maxRecords?: number;
      path?: string;
    };
    readCache?: {
      enabled?: boolean;
      maxAge?: string;
      maxBytes?: number;
      retention?: string;
      directory?: string;
    };
    loadControl?: {
      enabled?: boolean;
      maxConcurrent?: number;
      maxWait?: string;
    };
  };
  localExec?: {
    admission?: {
      enabled?: boolean;
      maxConcurrent?: number;
      maxWait?: string;
      backend?: 'flock' | 'pueue';
      pueueGroup?: string;
      testCommand?: string;
    };
  };
}

// ---------------------------------------------------------------------------
// Top-level key lists (exported per the reconciliation contract).
// ---------------------------------------------------------------------------

export const advisoryConvergenceKeys = [
  'protocolVersion',
  'decisionAuthority',
  'prNumber',
  'prHeadSha',
  'now',
  'primaryBotLogin',
  'applicability',
  'review',
  'threads',
  'pending',
  'lowRiskTier',
  'deadline',
  'waiver',
  'dispositionEvidence',
  'sameHeadReroll',
  'terminal',
  'converged',
  'waived',
  'ready',
  'reasons',
  'nextActions',
] as const satisfies readonly (keyof AdvisoryConvergenceVerdict)[];

export const advisoryWaitStateKeys = [
  'protocolVersion',
  'prHeadSha',
  'lastCopilotCommit',
  'copilotPending',
  'copilotPendingCoversHead',
  'outcome',
  'f3Outcome',
  'secondaryBotLogin',
  'secondaryBotLogins',
  'secondaryRequestLogins',
  'secondaryRequestNeeded',
  'now',
  'requestCap',
  'pendingWindowMinutes',
  'settledWindowMinutes',
  'pollIntervalMinutes',
  'capExhaustedRoute',
  'elapsedMinutes',
  'sameHeadMarkerPresent',
  'sameHeadRequestMarkerPresent',
  'earliestSameHeadAt',
  'sameHeadMarkerCount',
  'requestMarkerCount',
  'trustedMarkerSummary',
  'trustedMarkerActors',
  'trustedMarkerActorsSource',
  'copilotRecovery',
  'staleRequestRecovery',
  'reviewWait',
  'waitedSeconds',
  'waitEnded',
] as const satisfies readonly (keyof AdvisoryWaitStateReport)[];

export const branchConflictStateKeys = [
  'protocolVersion',
  'prNumber',
  'prHeadSha',
  'prBaseSha',
  'published',
  'mergeable',
  'mergeStateStatus',
  'branchState',
  'syncRecommendation',
  'baseAdvancedSinceMergeBase',
  'callSiteRouting',
  'readOnly',
  'worktreeUnchanged',
  'diagnostics',
] as const satisfies readonly (keyof BranchConflictResult)[];

export const claimMarkerKeys = [
  'agentId',
  'claimId',
  'supersedes',
  'branch',
  'createdAt',
] as const satisfies readonly (keyof ParsedClaimMarker)[];

export const providerOutageDeclarationKeys = [
  'actor',
  'service',
  'startedAt',
  'expiresAt',
  'createdAt',
] as const satisfies readonly (keyof ParsedProviderOutageDeclaration)[];

export const providerOutageParkKeys = [
  'actor',
  'issueNumber',
  'service',
  'headSha',
  'claimId',
  'parkedAt',
  'blockers',
  'createdAt',
] as const satisfies readonly (keyof ParsedProviderOutagePark)[];

export const localValidationEvidenceKeys = [
  'actor',
  'headSha',
  'commandSet',
  'covers',
  'outcome',
  'createdAt',
] as const satisfies readonly (keyof ParsedLocalValidationEvidence)[];

export const discoverRoadmapUnionKeys = [
  'mode',
  'roots',
  'leaves',
  'diagnostics',
  'summary',
  'cache',
] as const satisfies readonly (keyof RoadmapGraphUnionReport)[];

export const discoverRoadmapIncompleteKeys = [
  'mode',
  'status',
  'incomplete',
  'cache',
] as const satisfies readonly (keyof DiscoverIncompleteReport)[];

export const iddMergeExecuteKeys = [
  'protocolVersion',
  'decisionAuthority',
  'mode',
  'prNumber',
  'prHeadSha',
  'ready',
  'blockers',
  'mergeCommand',
  'merged',
  'mergeResult',
  'adminFallbackUsed',
  'localHeadDrift',
  'postFailureState',
] as const satisfies readonly (keyof IddMergeExecuteVerdict)[];

export const iddRoadmapAuditExecuteKeys = [
  'protocolVersion',
  'decisionAuthority',
  'mode',
  'roadmapNumber',
  'ready',
  'blockers',
  'evidenceBody',
  'closed',
  'claimReleased',
  'result',
  'viewerLoginUnavailable',
  'localCoordinationNote',
  'nothingSent',
] as const satisfies readonly (keyof IddRoadmapAuditExecuteVerdict)[];

export const forcedHandoffMarkerKeys = [
  'oldAgentId',
  'oldClaimId',
  'newAgentId',
  'newClaimId',
  'branch',
  'linkedPr',
  'forcedBy',
  'reason',
  'timestamp',
  'contextScope',
  'createdAt',
] as const satisfies readonly (keyof ParsedForcedHandoffMarker)[];

export const liveStatusDigestKeys = [
  'phase',
  'claim',
  'branch',
  'lastChecked',
  'openBlockers',
  'nextAction',
  'authoritativeBy',
] as const satisfies readonly (keyof LiveStatusDigestFields)[];

export const phaseGraphKeys = [
  'version',
  'nodes',
] as const satisfies readonly (keyof PhaseGraphDocument)[];

export const issueAuthoringReviewInputKeys = [
  'title',
  'body',
  'packet',
] as const satisfies readonly (keyof IssueAuthoringReviewInput)[];

const distributionManifestKeys = [
  'schemaVersion',
  'sourceCommit',
  'components',
] as const satisfies readonly (keyof DistributionManifest)[];

const distributionSelectionKeys = [
  'schemaVersion',
  'repository',
  'session',
  'verdict',
  'selected',
  'previousVerifiedSet',
  'packageVersion',
  'preparation',
  'compatibility',
  'source',
  'recovery',
  'receipt',
  'cause',
  'mutation',
] as const satisfies readonly (keyof DistributionSelection)[];

export const provisionalDecisionRecordKeys = [
  'schemaVersion',
  'recordId',
  'source',
  'bundleGeneration',
  'decisionGeneration',
  'claimLineage',
  'evidenceReferences',
  'event',
] as const satisfies readonly (keyof ProvisionalDecisionRecord)[];

export const provisionalDecisionCommandResultKeys = [
  'recordId',
  'commentUrl',
  'reason',
  'plan',
  'state',
  'action',
] as const satisfies readonly (keyof ProvisionalDecisionCommandResult)[];

export const onboardingHearingCatalogKeys = [
  'version',
  'items',
] as const satisfies readonly (keyof OnboardingHearingCatalog)[];

export const onboardingHearingTranscriptKeys = [
  'version',
  'confirmedAt',
  'answers',
] as const satisfies readonly (keyof OnboardingHearingTranscript)[];

export const tokenCostSampleKeys = [
  'schemaVersion',
  'kind',
  'vendor',
  'model',
  'attribution',
  'outcome',
  'usage',
  'compactionCount',
  'startedAt',
  'endedAt',
  'vendorSessionId',
  'issueNumber',
  'stages',
  'claimId',
  'prNumber',
  'effort',
  'toolCallCount',
  'turnCount',
  'includesSubagents',
  'ambiguous',
] as const satisfies readonly (keyof TokenCostSample)[];

export const tokenCostEventKeys = [
  'schemaVersion',
  'event',
  'stageId',
  'at',
  'vendor',
  'vendorSessionId',
  'claimId',
  'issueNumber',
  'usage',
] as const satisfies readonly (keyof TokenCostEvent)[];

export const workerReportKeys = [
  'schemaVersion',
  'issue',
  'pullRequest',
  'claimId',
  'harness',
  'workerHandle',
  'terminalPhase',
  'outcome',
  'verifiedAt',
  'recordedAt',
  'vendorSessionId',
  'reviewRounds',
  'stalls',
  'deviations',
  'frictions',
  'followUps',
  'unfiledFollowUps',
] as const satisfies readonly (keyof WorkerReport)[];

export const tokenCostSnapshotKeys = [
  'schemaVersion',
  'generatedAt',
  'minPublishableSamples',
  'minPublishableVendors',
  'publishable',
  'sampleCount',
  'vendors',
  'asOf',
  'totalUsage',
  'turnCount',
  'toolCallCount',
  'stageUsage',
  'compactionCount',
  'cacheHitRatio',
  'successRateByModel',
  'successRateByVendor',
] as const satisfies readonly (keyof TokenCostSnapshot)[];

export const policyConfigKeys = [
  '$schema',
  'iddVersion',
  'markerPrefix',
  'developmentBranch',
  'provider',
  'mergePolicy',
  'orchestrator',
  'mergePolicyAck',
  'reviewPolicy',
  'threadResolutionPolicy',
  'authoringLanguage',
  'claimTiming',
  'trustedMarkerActors',
  'advisoryBotLogins',
  'workshop',
  'commands',
  'helperRuntime',
  'issueScope',
  'instructionsSource',
  'orphanFirstPolicy',
  'skipIssueAuthorApprovalGate',
  'standingApprovals',
  'autoDecide',
  'dangerouslyAutoDecide',
  'critiqueLoopProfile',
  'mergeHandoffActor',
  'externalAdvisoryBot',
  'maintainerApprovalActorPolicy',
  'maintainerApprovalActors',
  'stallRecovery',
  'forcedHandoff',
  'forced-handoff',
  'forcedHandoffMode',
  'forced-handoff-mode',
  'forcedHandoffAuthority',
  'forced-handoff-authority',
  'markerTrust',
  'markerTrustAllowCollaboratorMarkers',
  'allowCollaboratorMarkers',
  'advisoryWait',
  'reviewWait',
  'advisoryConvergence',
  'ciWait',
  'ciGate',
  'discover',
  'claim',
  'critiqueLoop',
  'reviewEscalation',
  'approvalSignals',
  'issueAuthoring',
  'autopilotSuitability',
  'worktreeGuard',
  'upstreamEscalation',
  'labels',
  'mergeGate',
  'providerOutage',
  'localValidationEvidence',
  'providerHealth',
  'githubApi',
  'localExec',
] as const satisfies readonly (keyof PolicyConfigFile)[];

export const userGlobalConfigKeys = [
  '$schema',
  'iddVersion',
  'markerPrefix',
  'developmentBranch',
  'provider',
  'mergePolicy',
  'mergePolicyAck',
  'reviewPolicy',
  'threadResolutionPolicy',
  'authoringLanguage',
  'claimTiming',
  'trustedMarkerActors',
  'advisoryBotLogins',
  'workshop',
  'commands',
  'helperRuntime',
  'issueScope',
  'orphanFirstPolicy',
  'skipIssueAuthorApprovalGate',
  'critiqueLoopProfile',
  'mergeHandoffActor',
  'externalAdvisoryBot',
  'maintainerApprovalActorPolicy',
  'maintainerApprovalActors',
  'stallRecovery',
  'forcedHandoff',
  'forced-handoff',
  'forcedHandoffMode',
  'forced-handoff-mode',
  'forcedHandoffAuthority',
  'forced-handoff-authority',
  'markerTrust',
  'markerTrustAllowCollaboratorMarkers',
  'allowCollaboratorMarkers',
  'advisoryWait',
  'advisoryConvergence',
  'ciWait',
  'ciGate',
  'providerOutage',
  'localValidationEvidence',
  'providerHealth',
  'githubApi',
  'discover',
  'claim',
  'critiqueLoop',
  'reviewEscalation',
  'approvalSignals',
  'issueAuthoring',
  'autopilotSuitability',
  'worktreeGuard',
  'upstreamEscalation',
  'labels',
  'mergeGate',
  'overrides',
] as const satisfies readonly (keyof UserGlobalPolicyDocument)[];

// PreMergeReadinessReport is index-signature typed (its summary builder
// returns `Record<string, unknown>` plus a handful of named fields), so
// `keyof` collapses to `string | number`: the `satisfies` below is vacuous and no
// compile-time exhaustiveness witness is possible for this entry. The
// runtime parity test against the schema's `properties` keys still
// catches schema-side drift; type-side drift is not detectable until the
// report type is narrowed to a structural shape.
export const preMergeReadinessKeys = [
  'protocolVersion',
  'decisionAuthority',
  'prHeadSha',
  'now',
  'reviewBaseline',
  'reviewCurrency',
  'secondaryQuietWindow',
  'threads',
  'unrepliedComments',
  'reviewerStates',
  'advisoryWait',
  'ci',
  'claim',
  'dispositionEvidence',
  'waiverEvidence',
  'advisoryConvergenceWaiverPrecondition',
  'claimIdentityInstalledAt',
  'ignoredForcedHandoffs',
  'staleSelfWaiver',
  'branchCurrency',
  'trustedMarkerActors',
  'trustedMarkerActorsSource',
  'localValidationEvidence',
  'developmentBranchTarget',
  'closingSet',
  'deferFollowUps',
  'staleRequestRecovery',
  'reviewWait',
  'provisionalRead',
  'repositoryFileBlockers',
  'ready',
  'blockers',
] as const satisfies readonly (keyof PreMergeReadinessReport)[];

export const stalledSessionQuietCheckKeys = [
  'repository',
  'pr',
  'policy',
  'quiet_window_met',
  'quiet_window_ms',
  'window_start',
  'now',
  'latest_activity',
  'latest_activity_type',
  'reason',
  'evidence',
] as const satisfies readonly (keyof StalledSessionQuietCheckReport)[];

export const providerHealthKeys = [
  'protocolVersion',
  'now',
  'services',
] as const satisfies readonly (keyof ProviderHealthReport)[];

// ---------------------------------------------------------------------------
// Compile-time exhaustiveness witnesses.
//
// Resolves to `true` only when `Covered` exhausts `keyof T`; assigning
// `true` below therefore fails `pnpm run typecheck` the moment a key is
// added to an exported type without being added to the key list.
// ---------------------------------------------------------------------------

type CoversAllKeysOf<T, Covered extends PropertyKey> =
  Exclude<keyof T, Covered> extends never ? true : false;

export const trialMergeAuditKeys = [
  'protocolVersion',
  'verdict',
  'prHeadSha',
  'baseSha',
  'trialCommit',
  'commands',
  'toolingChanged',
  'install',
  'worktreeRemoved',
  'reasons',
] as const satisfies readonly (keyof TrialMergeAuditResult)[];

const exhaustivenessWitnesses: {
  advisoryWaitState: CoversAllKeysOf<
    AdvisoryWaitStateReport,
    (typeof advisoryWaitStateKeys)[number]
  >;
  branchConflictState: CoversAllKeysOf<
    BranchConflictResult,
    (typeof branchConflictStateKeys)[number]
  >;
  providerHealth: CoversAllKeysOf<
    ProviderHealthReport,
    (typeof providerHealthKeys)[number]
  >;
  claimMarker: CoversAllKeysOf<
    ParsedClaimMarker,
    (typeof claimMarkerKeys)[number]
  >;
  discoverRoadmapUnion: CoversAllKeysOf<
    RoadmapGraphUnionReport,
    (typeof discoverRoadmapUnionKeys)[number]
  >;
  discoverRoadmapIncomplete: CoversAllKeysOf<
    DiscoverIncompleteReport,
    (typeof discoverRoadmapIncompleteKeys)[number]
  >;
  forcedHandoffMarker: CoversAllKeysOf<
    ParsedForcedHandoffMarker,
    (typeof forcedHandoffMarkerKeys)[number]
  >;
  iddMergeExecute: CoversAllKeysOf<
    IddMergeExecuteVerdict,
    (typeof iddMergeExecuteKeys)[number]
  >;
  iddRoadmapAuditExecute: CoversAllKeysOf<
    IddRoadmapAuditExecuteVerdict,
    (typeof iddRoadmapAuditExecuteKeys)[number]
  >;
  liveStatusDigest: CoversAllKeysOf<
    LiveStatusDigestFields,
    (typeof liveStatusDigestKeys)[number]
  >;
  phaseGraph: CoversAllKeysOf<
    PhaseGraphDocument,
    (typeof phaseGraphKeys)[number]
  >;
  issueAuthoringReviewInput: CoversAllKeysOf<
    IssueAuthoringReviewInput,
    (typeof issueAuthoringReviewInputKeys)[number]
  >;
  distributionManifest: CoversAllKeysOf<
    DistributionManifest,
    (typeof distributionManifestKeys)[number]
  >;
  distributionSelection: CoversAllKeysOf<
    DistributionSelection,
    (typeof distributionSelectionKeys)[number]
  >;
  provisionalDecisionRecord: CoversAllKeysOf<
    ProvisionalDecisionRecord,
    (typeof provisionalDecisionRecordKeys)[number]
  >;
  provisionalDecisionCommandResult: CoversAllKeysOf<
    ProvisionalDecisionCommandResult,
    (typeof provisionalDecisionCommandResultKeys)[number]
  >;
  onboardingHearingCatalog: CoversAllKeysOf<
    OnboardingHearingCatalog,
    (typeof onboardingHearingCatalogKeys)[number]
  >;
  onboardingHearingTranscript: CoversAllKeysOf<
    OnboardingHearingTranscript,
    (typeof onboardingHearingTranscriptKeys)[number]
  >;
  policyConfig: CoversAllKeysOf<
    PolicyConfigFile,
    (typeof policyConfigKeys)[number]
  >;
  userGlobalConfig: CoversAllKeysOf<
    UserGlobalPolicyDocument,
    (typeof userGlobalConfigKeys)[number]
  >;
  stalledSessionQuietCheck: CoversAllKeysOf<
    StalledSessionQuietCheckReport,
    (typeof stalledSessionQuietCheckKeys)[number]
  >;
  tokenCostSample: CoversAllKeysOf<
    TokenCostSample,
    (typeof tokenCostSampleKeys)[number]
  >;
  tokenCostEvent: CoversAllKeysOf<
    TokenCostEvent,
    (typeof tokenCostEventKeys)[number]
  >;
  tokenCostSnapshot: CoversAllKeysOf<
    TokenCostSnapshot,
    (typeof tokenCostSnapshotKeys)[number]
  >;
  workerReport: CoversAllKeysOf<
    WorkerReport,
    (typeof workerReportKeys)[number]
  >;
  trialMergeAudit: CoversAllKeysOf<
    TrialMergeAuditResult,
    (typeof trialMergeAuditKeys)[number]
  >;
} = {
  advisoryWaitState: true,
  branchConflictState: true,
  providerHealth: true,
  claimMarker: true,
  discoverRoadmapUnion: true,
  discoverRoadmapIncomplete: true,
  forcedHandoffMarker: true,
  iddMergeExecute: true,
  iddRoadmapAuditExecute: true,
  liveStatusDigest: true,
  phaseGraph: true,
  issueAuthoringReviewInput: true,
  distributionManifest: true,
  distributionSelection: true,
  provisionalDecisionRecord: true,
  provisionalDecisionCommandResult: true,
  onboardingHearingCatalog: true,
  onboardingHearingTranscript: true,
  policyConfig: true,
  userGlobalConfig: true,
  stalledSessionQuietCheck: true,
  tokenCostSample: true,
  tokenCostEvent: true,
  tokenCostSnapshot: true,
  workerReport: true,
  trialMergeAudit: true,
};

// ---------------------------------------------------------------------------
// Canonical fixtures (compile-time side of the reconciliation).
// ---------------------------------------------------------------------------

const advisoryConvergenceFixture = {
  protocolVersion: '1',
  decisionAuthority: 'instructions',
  prNumber: 1340,
  prHeadSha: '0123456789abcdef0123456789abcdef01234567',
  now: '2026-07-11T12:00:00Z',
  primaryBotLogin: 'copilot',
  applicability: {
    scope: 'all-prs',
    status: 'applicable',
    reason: 'all-prs',
  },
  review: {
    found: true,
    reviewId: 'PRR_kwDOexample',
    commitId: '0123456789abcdef0123456789abcdef01234567',
    matchesHead: true,
    itemCount: 0,
    submittedAt: '2026-07-11T10:00:00Z',
    suppressedCount: 0,
    bodyShape: 'overview-v2',
    satisfied: true,
    suppressedCitation: {
      citedCount: 0,
      citationFreeCount: 0,
      citedDispositionsSatisfied: true,
      reviewAckValid: false,
    },
  },
  threads: {
    copilotThreadCount: 0,
    blockingIds: [],
    pendingDecisionIds: [],
    blockingCount: 0,
    satisfied: true,
  },
  pending: false,
  deadline: {
    minutes: 1440,
    headCommittedAt: '2026-07-11T09:00:00Z',
    headObservedAt: '2026-07-11T09:00:00Z',
    elapsedMinutes: 180,
    passed: false,
  },
  waiver: {
    mode: 'disabled',
    checkSelector: 'idd-advisory-convergence',
    activeClaimId: '',
    validCount: 0,
    outageRelieved: false,
    autoWaiverValid: false,
    decisionRuleFilesTouched: false,
    decisionRuleApprovalValid: false,
  },
  dispositionEvidence: {
    missingRegularCommentCount: 0,
    missingThreadCount: 0,
  },
  sameHeadReroll: {
    eligible: false,
    ineligibleReasons: ['review-item-count-not-positive'],
    count: 0,
    cap: 2,
    exhausted: false,
    latestAt: '',
    inFlight: false,
    requestable: false,
  },
  terminal: {
    cap: 2,
    completedCycleCount: 0,
    remainingBudget: 2,
    capExhausted: false,
    terminalWindowMinutes: 720,
    clockAnchor: '',
    elapsedMinutes: 0,
    windowElapsed: false,
    activeClaimProvided: false,
    state: 'NOT_TERMINAL',
    reason: 'active-claim-not-provided',
  },
  converged: true,
  waived: false,
  ready: true,
  reasons: [],
  nextActions: [],
} satisfies AdvisoryConvergenceVerdict;

const advisoryWaitStateFixture = {
  protocolVersion: '1',
  prHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  lastCopilotCommit: '',
  copilotPending: false,
  copilotPendingCoversHead: false,
  outcome: 'REQUEST_NEEDED',
  f3Outcome: 'SATISFIED',
  secondaryBotLogin: '',
  secondaryBotLogins: [],
  secondaryRequestLogins: [],
  secondaryRequestNeeded: false,
  now: '2026-06-11T17:00:00Z',
  requestCap: 30,
  pendingWindowMinutes: 30,
  settledWindowMinutes: 10,
  pollIntervalMinutes: 2,
  capExhaustedRoute: 'phase-specific',
  elapsedMinutes: 0,
  sameHeadMarkerPresent: false,
  sameHeadRequestMarkerPresent: false,
  earliestSameHeadAt: '',
  sameHeadMarkerCount: 0,
  requestMarkerCount: 0,
  trustedMarkerSummary: {
    viewerLogin: 'idd-bot',
    configuredTrustedActors: ['copilot-cli'],
    collaboratorTrustEnabled: false,
    trustedMarkerLogins: ['idd-bot'],
    trustedSameHeadMarkerCount: 0,
    untrustedSameHeadMarkerCount: 0,
    trustedRequestMarkerCount: 0,
    untrustedRequestMarkerCount: 0,
  },
  trustedMarkerActors: ['copilot-cli'],
  trustedMarkerActorsSource: 'config',
  copilotRecovery: {
    cap: 2,
    completedCycleCount: 0,
    remainingBudget: 2,
    capExhausted: false,
    terminalWindowMinutes: 720,
    clockAnchor: '',
    elapsedMinutes: 0,
    windowElapsed: false,
    activeClaimProvided: false,
    state: 'NOT_TERMINAL',
    reason: 'active-claim-not-provided',
  },
  staleRequestRecovery: {
    action: 'not-applicable',
    reason: 'not-pending',
  },
} satisfies AdvisoryWaitStateReport;

const trialMergeAuditFixture = {
  protocolVersion: '1',
  verdict: 'passed',
  prHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  trialCommit: 'cccccccccccccccccccccccccccccccccccccccc',
  commands: [
    {
      id: 'audit-docs',
      argv: ['node', 'scripts/audit-docs.mjs', '--check'],
      exitCode: 0,
      passed: true,
    },
  ],
  toolingChanged: [],
  install: { exitCode: 0, passed: true },
  worktreeRemoved: true,
  reasons: [],
} satisfies TrialMergeAuditResult;

const branchConflictStateFixture = {
  protocolVersion: '1',
  prNumber: 101,
  prHeadSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  prBaseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  published: true,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  branchState: 'clean',
  syncRecommendation: 'none',
  baseAdvancedSinceMergeBase: false,
  callSiteRouting: {
    eBranchSync: 'proceed-to-f1',
    e11: 'skip-merge',
    f1: 'proceed-to-f2',
  },
  readOnly: true,
  worktreeUnchanged: true,
  diagnostics: {
    mergeableSource: 'github-mergeable',
    conflictFiles: [],
    notes: [],
  },
} satisfies BranchConflictResult;

const providerHealthFixture = {
  protocolVersion: '1',
  now: '2026-09-01T00:00:00Z',
  services: {
    'advisory-review': {
      service: 'advisory-review',
      verdict: 'degraded',
      reason: 'failure-below-corroboration-threshold',
      distinctFailingPrCount: 1,
      distinctSuccessPrCount: 0,
      minCorroboratingPrs: 2,
    },
    'ci-actions': {
      service: 'ci-actions',
      verdict: 'healthy',
      reason: 'all-healthy',
      distinctFailingPrCount: 0,
      distinctSuccessPrCount: 3,
      minCorroboratingPrs: 2,
    },
  },
} satisfies ProviderHealthReport;

const claimMarkerFixture = {
  agentId: 'github-copilot-cli',
  claimId: 'claim-20260611T000000Z-874',
  supersedes: 'none',
  branch: 'issue/874-reconcile-schemas-json-exported',
  createdAt: '2026-06-11T00:00:00Z',
} satisfies ParsedClaimMarker;

const providerOutageDeclarationFixture = {
  actor: 'kurone-kito',
  service: 'idd-advisory-convergence',
  startedAt: '2026-09-01T05:00:00Z',
  expiresAt: '2026-09-02T05:00:00Z',
  createdAt: '2026-09-01T05:00:01Z',
} satisfies ParsedProviderOutageDeclaration;

const providerOutageParkFixture = {
  actor: 'claude-29738796',
  issueNumber: 2321,
  service: 'advisory-review',
  headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  claimId: 'f22dd6db-83f8-4e92-aaa9-23db47d10650',
  parkedAt: '2026-09-02T00:00:00Z',
  blockers: ['advisory-wait'],
  createdAt: '2026-09-02T00:00:05Z',
} satisfies ParsedProviderOutagePark;

const localValidationEvidenceFixture = {
  actor: 'kurone-kito',
  headSha: 'a'.repeat(40),
  commandSet: 'pre-push-validate',
  covers: ['idd-doctor', 'lint', 'pnpm-boundary'],
  outcome: 'pass',
  createdAt: '2026-09-01T05:00:01Z',
} satisfies ParsedLocalValidationEvidence;

const discoverRoadmapUnionFixture = {
  mode: 'all-roadmaps',
  roots: [
    {
      number: 100,
      title: 'roadmap 100',
      state: 'OPEN',
      roadmapMarkerId: 'epic-alpha',
      openLeafCount: 2,
      a15AuditRequired: false,
    },
    {
      number: 200,
      title: 'roadmap 200',
      state: 'OPEN',
      roadmapMarkerId: 'epic-beta',
      openLeafCount: 1,
      a15AuditRequired: false,
    },
  ],
  leaves: [
    {
      number: 101,
      title: 'scored leaf',
      state: 'OPEN',
      labels: [],
      classification: 'execution',
      roadmapMarkerId: '',
      autopilotSuitability: 5,
      effort: 'S',
      milestone: null,
      sourceRoots: [100],
    },
    {
      number: 201,
      title: 'shared unscored leaf',
      state: 'OPEN',
      labels: ['enhancement'],
      classification: 'execution',
      roadmapMarkerId: '',
      autopilotSuitability: null,
      effort: null,
      milestone: null,
      sourceRoots: [100, 200],
    },
  ],
  diagnostics: {
    duplicateReferences: [],
    cycles: [],
    inaccessibleReferences: [],
    unresolvedReferences: [],
  },
  summary: {
    rootCount: 2,
    leafCount: 2,
    scoredLeafCount: 1,
    sharedLeafCount: 1,
    duplicateReferenceCount: 0,
    cycleCount: 0,
    inaccessibleReferenceCount: 0,
    unresolvedReferenceCount: 0,
  },
  cache: {
    mode: 'hint',
    source: 'hint',
    ageMs: 60000,
    maxAgeMs: 300000,
    complete: true,
    enumerations: 0,
    exhaustionRefresh: false,
  },
} satisfies RoadmapGraphUnionReport;

const discoverRoadmapIncompleteFixture = {
  mode: 'all-roadmaps',
  status: 'incomplete',
  incomplete: {
    reason: 'rate-limit',
    phase: 'claim-state',
    lastCompletedPhase: 'traversal',
    counts: { unit: 'leaves', completed: 12, known: 19, leavesKnown: 19 },
    retryAt: '2026-10-01T03:15:00.000Z',
    retryAtSource: 'server',
    exhausted: false,
    recovery: {
      safeToRerun: true,
      sameArguments: true,
      notBefore: '2026-10-01T03:15:00.000Z',
      arguments: ['--all-roadmaps', '--with-claim-state', '--with-progress'],
    },
  },
  cache: {
    mode: 'off',
    source: 'live',
    ageMs: 0,
    maxAgeMs: 0,
    complete: false,
    enumerations: 1,
    exhaustionRefresh: false,
  },
} satisfies DiscoverIncompleteReport;

const forcedHandoffMarkerFixture = {
  oldAgentId: 'github-copilot-cli-old',
  oldClaimId: 'claim-20260512T090000Z-337-old',
  newAgentId: 'github-copilot-cli-new',
  newClaimId: 'claim-20260512T110000Z-337-new',
  branch: 'issue/337-feat-protocol-add-auditable-forced',
  linkedPr: '341',
  forcedBy: 'kurone-kito',
  reason: 'operator-approved-recovery',
  timestamp: '2026-05-12T11:00:00Z',
  contextScope: 'issue-plus-pr',
  createdAt: '2026-05-12T11:00:05Z',
} satisfies ParsedForcedHandoffMarker;

const iddMergeExecuteFixture = {
  protocolVersion: '1',
  decisionAuthority: 'instructions',
  mode: 'dry-run',
  prNumber: 994,
  prHeadSha: '0123456789abcdef0123456789abcdef01234567',
  ready: false,
  blockers: [
    {
      gate: 'advisory-wait',
      detail: 'f3Outcome is "WAIT" (expected "SATISFIED")',
    },
  ],
  mergeCommand:
    'gh pr merge 994 --merge --match-head-commit 0123456789abcdef0123456789abcdef01234567',
  merged: false,
  mergeResult: '',
  adminFallbackUsed: false,
  localHeadDrift: null,
} satisfies IddMergeExecuteVerdict;

const iddRoadmapAuditExecuteFixture = {
  protocolVersion: '1',
  decisionAuthority: 'instructions',
  mode: 'dry-run',
  roadmapNumber: 995,
  ready: false,
  blockers: [
    {
      kind: 'open-child',
      target: 1071,
      provenance: [995, 1071],
      detail: 'execution leaf #1071 is OPEN',
    },
  ],
  evidenceBody: '',
  closed: false,
  claimReleased: false,
  result: '',
} satisfies IddRoadmapAuditExecuteVerdict;

const liveStatusDigestFixture = {
  phase: 'E1',
  claim: 'claim-20260611T000000Z-874',
  branch: 'issue/874-reconcile-schemas-json-exported',
  lastChecked: '2026-06-11T00:30:00Z',
  openBlockers: 'none',
  nextAction: 'await CI completion',
  authoritativeBy: 'this comment',
} satisfies LiveStatusDigestFields;

const phaseGraphFixture = {
  version: '0.1.0',
  nodes: [
    { id: 'A1', next: ['B1'] },
    { id: 'B1', next: [] },
  ],
} satisfies PhaseGraphDocument;

const issueAuthoringReviewInputFixture = {
  title:
    'docs(idd-workflow): document the user-global issue-authoring delegate',
  body: '## Background\n\nThe guide is inaccurate.\n\n## Acceptance criteria\n\n- The guide names the fragment.',
  packet: {
    goal: 'Keep the guide accurate about the user-global file.',
    constraints: ['Change no source file.'],
    evidence: ['src/scripts/idd-config.mts'],
    relationships: [],
    checklist: ['a concrete surface and an objective verification are named'],
  },
} satisfies IssueAuthoringReviewInput;

const distributionManifestSourceCommit =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const distributionManifestFixture = {
  schemaVersion: 1,
  sourceCommit: distributionManifestSourceCommit,
  components: {
    instructions: {
      location:
        'https://github.com/kurone-kito/idd-skill/tree/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/idd-template',
      provenance: {
        kind: 'checkout',
        commit: distributionManifestSourceCommit,
      },
      files: [
        {
          path: 'README.md',
          sha256:
            'fe6a4289e91f5fce0ed74f0e191cd51848c4656ef8bcbf7f73bc6d47d16fec8f',
        },
      ],
      digest:
        'sha256:3d7a9226864bc649dce68f96f0f3bfd991b65fd75c011977a3e54114016858de',
    },
    skillBundles: {
      'issue-authoring': {
        location:
          'https://github.com/kurone-kito/idd-skill/tree/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/skills/issue-authoring',
        provenance: {
          kind: 'archive',
          commit: distributionManifestSourceCommit,
        },
        files: [
          {
            path: 'SKILL.md',
            sha256:
              'e981ea06de48e9f781a9da801821b0bb38f4eaf5a434f9be10894e5a63f3b843',
          },
        ],
        digest:
          'sha256:a55e5a9ca10d682c928f85b27337c78b9a5cf657ef2b4768d7c11dc9163b1d4f',
      },
      'idd-spec-audit': {
        location:
          'https://github.com/kurone-kito/idd-skill/tree/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/skills/idd-spec-audit',
        provenance: {
          kind: 'checkout',
          commit: distributionManifestSourceCommit,
        },
        files: [
          {
            path: 'SKILL.md',
            sha256:
              '3b9454ec1abc2fefc37671fa724ce2d22cb96733c37511ce1d3b1c9c297e8afc',
          },
        ],
        digest:
          'sha256:3b608e876cf5f4724facbe6180d9764a9499191811435fcbb235a66c54fc4e83',
      },
    },
    helper: {
      location:
        'https://github.com/kurone-kito/idd-skill/tree/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      provenance: {
        kind: 'checkout',
        commit: distributionManifestSourceCommit,
      },
      files: [
        {
          path: 'bin/idd-activation.mjs',
          sha256:
            '38549b6fcc11af28c49a41ec2a1712483c8e10061b1240c21d89d9b5e8d86497',
        },
      ],
      digest:
        'sha256:772230827337910adad6aedced8b3e157cb8b9b945fcf8d936c291bdb6e66658',
      invocation: {
        command: 'bin/idd-activation.mjs',
        argv: [],
      },
    },
  },
} satisfies DistributionManifest;

const distributionSelectionFixture = {
  schemaVersion: 1,
  repository: 'kurone-kito/idd-skill',
  session: { id: 'session-4821', binding: 'bound' },
  verdict: 'session-bound',
  selected: {
    sourceCommit: distributionManifestFixture.sourceCommit,
    components: distributionManifestFixture.components,
  },
  previousVerifiedSet: null,
  packageVersion: '1.0.0',
  preparation: 'prepared',
  compatibility: 'compatible',
  source: 'repository-pin',
  recovery: 'none',
  receipt: { status: 'verified' },
  mutation: 'none',
} satisfies DistributionSelection;

const provisionalDecisionRecordFixture = {
  schemaVersion: 1,
  recordId: 'record-4519-decision-1',
  source: {
    repository: 'kurone-kito/idd-skill',
    issueNumber: 4519,
    snapshot: {
      title: 'Example decision source',
      bodySha256: 'a'.repeat(64),
      updatedAt: '2026-10-20T00:00:00Z',
    },
  },
  bundleGeneration: 1,
  decisionGeneration: 1,
  claimLineage: [
    {
      claimId: 'claim-4519-1',
      agentId: 'codex-example',
      branch: 'issue/4519-example-decision',
      claimedAt: '2026-10-20T00:00:00Z',
    },
  ],
  evidenceReferences: ['https://github.com/kurone-kito/idd-skill/issues/4519'],
  event: {
    type: 'selected',
    question: 'Which behavior should the provisional implementation use?',
    selectedOption: {
      id: 'option-a',
      description: 'Keep the existing behavior',
      feasibilityRationale: 'The current implementation already supports it.',
      requirementFit: 'It meets the verified requirement.',
      consequences: 'No migration is needed for current users.',
      verification: 'Run the targeted schema validation checks.',
      reversalOrMigration: 'No reversal or migration is required.',
      rationale: 'It meets the verified requirement with no migration.',
    },
    feasibleAlternatives: [
      {
        id: 'option-b',
        description: 'Adopt the alternate behavior',
        feasibilityRationale: 'The repository can support this option.',
        requirementFit: 'It also meets the verified requirement.',
        consequences: 'It adds migration work for existing records.',
        verification: 'Validate migrated records against the schema.',
        reversalOrMigration: 'Existing records need a migration.',
        comparison: 'It adds migration work without improving the fit.',
        rejectionReason: 'Option A better matches the current evidence.',
      },
    ],
    executionCriteria: ['The selected behavior passes its targeted checks.'],
  },
} satisfies ProvisionalDecisionRecord;

const provisionalDecisionCommandResultFixture = {
  recordId: null,
  commentUrl: '',
  reason: 'The requested input needs correction.',
  state: 'refused',
  action: 'fix-input',
} satisfies ProvisionalDecisionCommandResult;

// A planned `work-completed` result: the only planned shape whose plan carries
// an existing record. Every nullable member of the plan is populated, so the
// fixture checks the non-null side of the exported union against the schema.
// It covers the result's shape, not a transcript of one command run.
const provisionalPlannedCandidateFixture = {
  ...provisionalDecisionRecordFixture,
  recordId: 'prov-0123456789abcdef0123456789abcdef',
  event: {
    type: 'work-completed',
    result: {
      kind: 'merged-pull-request',
      reference: 'https://github.com/kurone-kito/idd-skill/pull/5119',
      verifiedAt: '2026-10-20T01:00:00Z',
      headSha: 'b'.repeat(40),
      mergeCommitSha: 'c'.repeat(40),
    },
  },
} satisfies ProvisionalDecisionRecord;

const provisionalPlannedCommentUrl =
  'https://github.com/kurone-kito/idd-skill/issues/4519#issuecomment-4002';

const provisionalDecisionPlannedResultFixture = {
  recordId: provisionalPlannedCandidateFixture.recordId,
  commentUrl: provisionalPlannedCommentUrl,
  state: 'planned',
  plan: {
    candidateRecord: provisionalPlannedCandidateFixture,
    verifiedClaimLineage: [
      {
        ...provisionalDecisionRecordFixture.claimLineage[0],
        commentId: '4001',
      },
    ],
    verifiedAt: provisionalPlannedCandidateFixture.event.result.verifiedAt,
    locatedDecision: {
      recordId: provisionalDecisionRecordFixture.recordId,
      bundleGeneration: 1,
      decisionGeneration: 1,
      status: 'confirmation-pending',
      bundleState: 'accepting',
    },
    history: {
      comments: [
        {
          id: '4002',
          url: provisionalPlannedCommentUrl,
          body: `<!-- idd-provisional-decision-record:v1 -->\n${JSON.stringify(provisionalPlannedCandidateFixture)}`,
          authorLogin: 'kurone-kito',
          createdAt: '2026-10-20T01:00:05Z',
          edited: false,
          trustedAuthor: true,
        },
      ],
      complete: true,
      serverDate: 'Tue, 20 Oct 2026 01:00:10 GMT',
    },
    baseline: {
      title: provisionalDecisionRecordFixture.source.snapshot.title,
      bodySha256: provisionalDecisionRecordFixture.source.snapshot.bodySha256,
    },
    existingRecord: {
      commentId: '4002',
      commentUrl: provisionalPlannedCommentUrl,
      labelPresent: false,
    },
    pullRequest: {
      state: 'merged',
      headSha: 'b'.repeat(40),
      mergeCommitSha: 'c'.repeat(40),
      requiredChecksPassing: true,
    },
  },
} satisfies ProvisionalDecisionCommandResult;

const onboardingHearingCatalogFixture = {
  version: '1.0.0',
  items: [
    {
      id: 'gh-cli',
      step: '0',
      kind: 'check',
      prompt: 'Is gh installed and authenticated?',
      explanation: 'IDD depends on the gh CLI.',
    },
  ],
} satisfies OnboardingHearingCatalog;

const onboardingHearingTranscriptFixture = {
  version: '1.0.0',
  confirmedAt: '2026-08-25T15:00:00Z',
  answers: [{ id: 'merge-policy', value: 'fully_autonomous_merge' }],
} satisfies OnboardingHearingTranscript;

const tokenCostSampleFixture = {
  schemaVersion: 1,
  kind: 'issue-loop',
  vendor: 'grok',
  model: 'grok-4.6',
  attribution: 'marker-join',
  outcome: 'merged',
  usage: {
    inputUncached: 1,
    cacheRead: 0,
    cacheCreation: 0,
    output: 1,
    reasoning: 0,
  },
  compactionCount: 0,
  startedAt: '2026-08-25T15:00:00Z',
  endedAt: '2026-08-25T16:00:00Z',
  vendorSessionId: 'sess',
  issueNumber: 2288,
  stages: [
    {
      id: 'work',
      usage: {
        inputUncached: 1,
        cacheRead: 0,
        cacheCreation: 0,
        output: 1,
        reasoning: 0,
      },
    },
  ],
} satisfies TokenCostSample;

const tokenCostEventFixture = {
  schemaVersion: 1,
  event: 'enter',
  stageId: 'work',
  at: '2026-08-25T15:10:00Z',
  vendor: 'claude',
} satisfies TokenCostEvent;

const workerReportFixture = {
  schemaVersion: 1,
  issue: 'kurone-kito/idd-skill#3836',
  pullRequest: null,
  claimId: 'e6afe472-bb40-4395-9019-7723167c6d57',
  harness: 'claude-code',
  workerHandle: 'agent-a1b2c3',
  terminalPhase: 'F4',
  outcome: 'merged',
  verifiedAt: '2026-10-08T12:40:00Z',
  recordedAt: '2026-10-08T12:41:30Z',
  vendorSessionId: null,
  reviewRounds: 2,
  stalls: [{ phase: 'D', summary: 'CI queue delayed the first check.' }],
  deviations: [{ phase: 'E4', summary: 'Replied before the watermark.' }],
  frictions: [
    {
      phase: 'B1',
      summary: 'The naming rule was easy to misread.',
      file: '.github/instructions/idd-work.instructions.md',
    },
  ],
  followUps: ['kurone-kito/idd-skill#3851'],
  unfiledFollowUps: ['The worker found another issue to consider.'],
} satisfies WorkerReport;

const tokenCostZeroPercentiles = { p25: 0, p50: 0, p75: 0 };
const tokenCostZeroUsagePercentiles = {
  inputUncached: tokenCostZeroPercentiles,
  cacheRead: tokenCostZeroPercentiles,
  cacheCreation: tokenCostZeroPercentiles,
  output: tokenCostZeroPercentiles,
  reasoning: tokenCostZeroPercentiles,
};

const tokenCostSnapshotFixture = {
  schemaVersion: 1,
  generatedAt: '2026-08-25T16:00:00Z',
  minPublishableSamples: 10,
  minPublishableVendors: 2,
  publishable: false,
  sampleCount: 0,
  vendors: [],
  asOf: '2026-08-25',
  totalUsage: tokenCostZeroUsagePercentiles,
  stageUsage: [],
  compactionCount: tokenCostZeroPercentiles,
  cacheHitRatio: 0,
  successRateByModel: {},
  successRateByVendor: {},
} satisfies TokenCostSnapshot;

const policyConfigFixture = {
  iddVersion: '1.0.0',
  markerPrefix: 'idd-skill',
  mergePolicy: 'fully_autonomous_merge',
  reviewPolicy: 'copilot-advisory',
  threadResolutionPolicy: 'fast-agent-resolve',
  claimTiming: { staleAge: 'PT24H', heartbeatInterval: 'PT12H' },
  trustedMarkerActors: ['copilot-cli'],
  commands: {
    'install-deps': 'true',
    'fix-validate': 'npx biome check --write',
    'pre-push-validate': 'npx biome check',
    'post-fix-validate': 'npx biome check --write && npx markdownlint-cli2',
  },
  stallRecovery: { quietWindow: 'PT30M' },
  forcedHandoff: {
    mode: 'disabled',
    authorityPolicy: 'owners-and-maintainers-only',
  },
  markerTrust: { allowCollaboratorMarkers: false },
  advisoryWait: {
    convergenceScope: 'all-prs',
    requestCap: 30,
    pendingWindow: 'PT30M',
    settledWindow: 'PT10M',
    pollInterval: 'PT2M',
    capExhaustedRoute: 'phase-specific',
  },
  ciWait: {
    runningTimeout: 'PT30M',
    generationTimeout: 'PT10M',
    rerunPolicy: 'rerun-once',
  },
  ciGate: {
    externalChecks: {
      advisory: [{ selector: 'Copilot code review', matchMode: 'exact' }],
      waivable: [{ selector: 'CodeRabbit*', matchMode: 'glob' }],
    },
    externalCheckWaivers: {
      mode: 'maintainer-authorized',
      authorityPolicy: 'owners-and-maintainers-only',
      maxValidity: 'PT24H',
    },
    trustEmptyProtectionReads: true,
    trustSourcePinnedRequiredChecks: true,
    allowNoRequiredChecksInGlobalOnly: true,
    cancelTolerantChecks: ['node-22 / test'],
    substituteRequiredChecks: ['local/ci'],
  },
  discover: {
    activeClaimPreScanBatchSize: 10,
    selectionDesync: 'off',
    legacyRoots: [1234],
  },
  claim: { verifySettleDelay: 'PT5S' },
  critiqueLoop: {
    cPhaseLowSeveritySkipAfter: 2,
    e10NoProgressHoldAfter: 3,
    e10MaxPasses: 2,
    deferAfterRounds: 12,
    deferByUrgency: 'off',
    triageRecord: 'off',
    deferRelaxAtRounds: [4, 7],
    deferNeedsDecision: 'on',
    subagentWaitCeiling: 'PT20M',
  },
  reviewEscalation: {
    changesRequestedFirstEscalation: 'PT24H',
    changesRequestedSecondEscalation: 'PT48H',
  },
  approvalSignals: {
    readyLabelName: 'idd:ready',
    labelFreshnessMode: 'presence-only',
  },
  issueAuthoring: {
    maxClarificationRounds: 3,
    authoringLabelName: 'status:authoring',
    authoringStaleAge: 'PT4H',
    heartbeatCoalesceWindow: 'PT2M',
    journalIssue: 'kurone-kito/idd-skill#2674',
  },
  autopilotSuitability: { floor: 3, enabled: true, effortL: 'allow' },
  worktreeGuard: {
    enabled: true,
    branchPatterns: ['issue/*', 'roadmap-audit/*'],
  },
  upstreamEscalation: { enabled: true },
  labels: {
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
    authoringOnlyLabelName: 'status:authoring-only',
    untrustedLabelerLogins: ['triage-bot'],
  },
  mergeGate: { soloCodeownerAdminFallback: 'auto-admin-retry' },
  providerOutage: {
    declarationTarget: 1234,
    maxValidity: 'PT24H',
    maxParkedChanges: 10,
  },
  githubApi: {
    telemetry: {
      enabled: false,
      maxRecords: 100,
      path: '/var/tmp/idd-github-api-telemetry.jsonl',
    },
    readCache: {
      enabled: false,
      maxAge: 'PT5M',
      maxBytes: 104857600,
      retention: 'PT24H',
    },
    loadControl: {
      enabled: false,
      maxConcurrent: 1,
      maxWait: 'PT30S',
    },
  },
} satisfies PolicyConfigFile;

const userGlobalConfigFixture = {
  markerPrefix: 'idd',
  overrides: [
    {
      match: { repo: 'example/project' },
      config: { mergePolicy: 'human_merge' },
    },
  ],
} satisfies UserGlobalPolicyDocument;

const preMergeReadinessFixture = {
  protocolVersion: '1',
  decisionAuthority: 'instructions',
  prHeadSha: '1111111111111111111111111111111111111111',
  now: '2026-05-12T00:00:00Z',
  reviewCurrency: {
    watermarkPresent: true,
    watermark: {
      agentId: 'github-copilot-cli',
      claimId: 'claim-123',
      headSha: '1111111111111111111111111111111111111111',
      maxActivityUpdatedAt: '2026-05-11T23:56:00Z',
      totalItemCount: 3,
      latestCiCompletedAt: '2026-05-11T23:57:00Z',
      createdAt: '2026-05-11T23:58:00Z',
    },
    live: {
      totalItemCount: 3,
      maxActivityUpdatedAt: '2026-05-11T23:56:00Z',
      latestCiCompletedAt: '2026-05-11T23:57:00Z',
      latestPassingCiCompletedAt: '2026-05-11T23:57:00Z',
      counts: { comments: 0, reviews: 2, threads: 1 },
      ackOnly: {
        advisoryBotLogins: ['coderabbitai[bot]'],
        source: 'config',
        dispositionsPresent: true,
        latestDispositionAt: '2026-05-11T23:56:00Z',
        items: [],
      },
      effective: {
        maxActivityUpdatedAt: '2026-05-11T23:56:00Z',
        totalItemCount: 3,
      },
    },
    comparisonRoute: 'proceed',
    comparisonReason: 'snapshot-current',
  },
  secondaryQuietWindow: {
    minutes: 0,
    configuredMinutes: 0,
    anchorAt: 'none',
    elapsedMinutes: null,
    elapsed: true,
    remainingMinutes: 0,
    declined: false,
  },
  threads: {
    unresolvedCount: 1,
    actionableCount: 0,
    awaitingReviewerCount: 1,
    amdBlockingCount: 0,
    conversationResolveAgentCount: 0,
    conversationResolveAuthorCount: 0,
    classifications: [
      { id: 'thread-awaiting', classification: 'awaiting-reviewer' },
    ],
  },
  unrepliedComments: { count: 0, items: [] },
  reviewerStates: {
    reviewDecision: 'APPROVED',
    requiredApprovingReviewCount: 0,
    requireCodeOwnerReview: true,
    requiresConversationResolution: false,
    requiredReviewerLogins: [],
    requiredReviewerTeams: [],
    codeownerUserLogins: ['owner-reviewer'],
    codeownerTeamSlugs: [],
    unmatchedCodeownerFiles: [],
    latestByAuthor: [
      {
        login: 'copilot-pull-request-reviewer[bot]',
        state: 'APPROVED',
        submittedAt: '2026-05-11T23:54:00Z',
        isHuman: false,
        isAdvisoryBot: true,
        isCodeowner: false,
        isRequiredReviewer: false,
      },
      {
        login: 'owner-reviewer',
        state: 'APPROVED',
        submittedAt: '2026-05-11T23:55:00Z',
        isHuman: true,
        isAdvisoryBot: false,
        isCodeowner: true,
        isRequiredReviewer: false,
      },
    ],
    humanApprovedCount: 1,
    requiredApprovalsSatisfied: true,
    codeownerApprovalSatisfied: true,
    codeownerSelfApproval: {
      status: 'not_applicable',
      reason: 'codeowner-approval-satisfied',
      prAuthorLogin: 'pr-author',
      directCodeownerUserLogins: ['owner-reviewer'],
      codeownerTeamSlugs: [],
      requireCodeOwnerReview: true,
      codeownerApprovalSatisfied: true,
      bypassDetected: false,
      bypassMode: 'none',
      currentUserCanBypass: 'never',
      rulesetBypassUnreadable: false,
      prAuthorIsSoleEligibleCodeowner: false,
      codeownerEligibilityUnreadable: false,
    },
    humanChangesRequestedCount: 0,
    blockingChangesRequestedLogins: [],
  },
  advisoryWait: {
    outcome: 'SATISFIED',
    f3Outcome: 'SATISFIED',
    lastCopilotCommit: '1111111111111111111111111111111111111111',
    copilotPending: false,
    copilotPendingCoversHead: false,
    sameHeadMarkerPresent: false,
    earliestSameHeadAt: '',
    sameHeadMarkerCount: 0,
    requestMarkerCount: 0,
    requestCap: 30,
    pendingWindowMinutes: 30,
    settledWindowMinutes: 10,
    pollIntervalMinutes: 2,
    capExhaustedRoute: 'phase-specific',
    elapsedMinutes: 0,
    copilotUnavailable: false,
    copilotUnavailableWaived: false,
  },
  ci: {
    status: 'success',
    noRequiredChecksConfigured: false,
    protectionReadsUnreadable: false,
    presentRunConclusion: 'all-passing',
    requiredCheckCount: 1,
    generatedRequiredCheckCount: 1,
    requiredChecksGenerated: true,
    requiredChecksPassing: true,
    requiredCheckNames: ['lint'],
    missingRequiredCheckNames: [],
    discardedNonPassingRequiredChecks: [],
    sourcePinnedRequiredCheckNames: [],
    sourcePinnedUnresolved: false,
    identityUnresolvedRequiredCheckNames: [],
    nonTargetEventRequiredCheckNames: [],
    preDowngradeStatus: 'success',
    checks: [
      {
        name: 'lint',
        state: 'SUCCESS',
        completedAt: '2026-05-11T23:57:00Z',
        required: true,
      },
    ],
  },
  claim: {
    expectedClaimId: 'claim-123',
    expectedAgentId: 'github-copilot-cli',
    activeClaimPresent: true,
    activeClaim: {
      agentId: 'github-copilot-cli',
      claimId: 'claim-123',
      supersedes: 'none',
      branch: 'issue/309-pre-merge-readiness',
      createdAt: '2026-05-11T23:20:00Z',
    },
    matchesExpectedClaim: true,
    claimLost: false,
    reason: 'match',
  },
  waiverEvidence: {
    valid: [],
    expired: [],
    wrongHead: [],
    wrongClaim: [],
    unauthorized: [],
    insufficientAuthority: [],
    malformed: [],
    notConfigured: [],
    modeDisabled: [],
    edited: [],
  },
  advisoryConvergenceWaiverPrecondition: {
    checkSelector: 'idd-advisory-convergence',
    deadlineMinutes: 1440,
    headCommittedAt: 'none',
    headObservedAt: 'none',
    elapsedMinutes: null,
    deadlinePassed: false,
    terminalUnavailable: false,
    open: false,
  },
  claimIdentityInstalledAt: '2026-05-11T23:20:00Z',
  staleSelfWaiver: {
    stale: false,
    checkSelector: 'idd-advisory-convergence',
    reason: null,
    expiresAt: '',
    waiverClaimId: '',
  },
  branchCurrency: {
    mergeStateStatus: 'CLEAN',
    mergeable: 'MERGEABLE',
    requiresUpToDateHead: false,
    requiresUpToDateHeadSource: 'none',
  },
  closingSet: {
    status: 'match',
    expected: [309],
    actual: [309],
    extra: [],
    missing: [],
    strayCommitCloses: [],
  },
  trustedMarkerActors: ['copilot-cli'],
  trustedMarkerActorsSource: 'config',
  ready: true,
  blockers: [],
} satisfies PreMergeReadinessReport;

const stalledSessionQuietCheckFixture = {
  repository: { owner: 'kurone-kito', repo: 'idd-skill' },
  pr: {
    number: 874,
    title: 'test: reconcile schemas with exported types',
    head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    html_url: 'https://github.com/kurone-kito/idd-skill/pull/874',
  },
  policy: { quiet_window_ms: 1_800_000, claim_created_at: null },
  quiet_window_met: true,
  quiet_window_ms: 1_800_000,
  window_start: '2026-06-11T00:00:00Z',
  now: '2026-06-11T00:30:00Z',
  latest_activity: null,
  latest_activity_type: null,
  reason: 'no-activity-in-window',
  evidence: {
    activity_count_in_window: 0,
    // One element on purpose: it exercises (and pins) the nested
    // never-validating timestamp union, so a partial schema fix cannot
    // leave real documents failing while the suite stays green.
    blocking_activities: [
      {
        type: 'review-comment',
        timestamp: '2026-06-11T00:00:00Z',
      },
    ],
    has_heartbeat_in_window: false,
    has_ci_running: false,
    has_branch_tip_movement: false,
  },
} satisfies StalledSessionQuietCheckReport;

// ---------------------------------------------------------------------------
// The reconciliation table (single source of truth).
// ---------------------------------------------------------------------------

const dispositionNonReviewNoticesKeys = [
  'mode',
  'prNumber',
  'headSha',
  'planned',
  'status',
  'applied',
  'failed',
  'staleSkipped',
  'skipped',
] as const satisfies readonly (keyof DispositionReport)[];

const dispositionNonReviewNoticesFixture = {
  mode: 'apply',
  prNumber: 7,
  headSha: '0123456789abcdef0123456789abcdef01234567',
  planned: [],
  status: 'applied',
  applied: [{ noticeId: 1, commentId: 1000 }],
  failed: [],
  staleSkipped: [
    {
      noticeId: 3,
      botLogin: 'chatgpt-codex-connector[bot]',
      reason: 'codex-review-running-at-post-time',
    },
  ],
  skipped: [
    {
      noticeId: 2,
      botLogin: 'coderabbitai[bot]',
      reason: 'already-dispositioned',
    },
  ],
} satisfies DispositionReport;

const resolveReviewThreadKeys = [
  'mode',
  'prNumber',
  'commentId',
  'threadId',
  'alreadyResolved',
  'reviewId',
  'itemTitle',
  'itemIndex',
  'body',
  'status',
  'replyId',
  'error',
  'triage',
] as const satisfies readonly (keyof ResolveReviewThreadReport)[];

const resolveReviewThreadFixture = {
  mode: 'apply',
  prNumber: 7,
  commentId: 1001,
  threadId: 'thread-node-id',
  alreadyResolved: false,
  body: '**Accepted** — fixed in abc\n\n<!-- idd-skill-review-reply -->',
  status: 'applied',
  replyId: 4242,
} satisfies ResolveReviewThreadReport;

const postIddMarkerKeys = [
  'mode',
  'type',
  'target',
  'number',
  'body',
  'commentId',
  'url',
  'warnings',
  'operationLocal',
  'verdict',
  'reason',
  'proof',
  'nextAction',
] as const satisfies readonly (keyof PostIddMarkerResult)[];

const postIddMarkerFixture = {
  mode: 'apply',
  type: 'claim',
  target: 'issue',
  number: 1047,
  commentId: 4800026123,
  url: 'https://github.com/kurone-kito/idd-skill/issues/1047#issuecomment-4800026123',
} satisfies PostIddMarkerResult;

const SCHEMA_TEST_DATA: Record<CatalogSchemaFile, SchemaTestData> = {
  'disposition-non-review-notices.schema.json': {
    keys: dispositionNonReviewNoticesKeys,
    fixture: dispositionNonReviewNoticesFixture,
  },
  'resolve-review-thread.schema.json': {
    keys: resolveReviewThreadKeys,
    fixture: resolveReviewThreadFixture,
  },
  'post-idd-marker.schema.json': {
    keys: postIddMarkerKeys,
    fixture: postIddMarkerFixture,
  },
  'advisory-convergence.schema.json': {
    keys: advisoryConvergenceKeys,
    fixture: advisoryConvergenceFixture,
  },
  'advisory-wait-state.schema.json': {
    keys: advisoryWaitStateKeys,
    fixture: advisoryWaitStateFixture,
  },
  'branch-conflict-state.schema.json': {
    keys: branchConflictStateKeys,
    fixture: branchConflictStateFixture,
  },
  'trial-merge-audit.schema.json': {
    keys: trialMergeAuditKeys,
    fixture: trialMergeAuditFixture,
  },
  'provider-health.schema.json': {
    keys: providerHealthKeys,
    fixture: providerHealthFixture,
  },
  'claim-marker.schema.json': {
    keys: claimMarkerKeys,
    fixture: claimMarkerFixture,
  },
  'provider-outage-declaration.schema.json': {
    keys: providerOutageDeclarationKeys,
    fixture: providerOutageDeclarationFixture,
  },
  'provider-outage-park.schema.json': {
    keys: providerOutageParkKeys,
    fixture: providerOutageParkFixture,
  },
  'local-validation-evidence.schema.json': {
    keys: localValidationEvidenceKeys,
    fixture: localValidationEvidenceFixture,
  },
  'token-cost-event.schema.json': {
    keys: tokenCostEventKeys,
    fixture: tokenCostEventFixture,
  },
  'token-cost-sample.schema.json': {
    keys: tokenCostSampleKeys,
    fixture: tokenCostSampleFixture,
  },
  'token-cost-snapshot.schema.json': {
    keys: tokenCostSnapshotKeys,
    fixture: tokenCostSnapshotFixture,
  },
  'worker-report.schema.json': {
    keys: workerReportKeys,
    fixture: workerReportFixture,
  },
  'discover-roadmap-union.schema.json': {
    keys: discoverRoadmapUnionKeys,
    fixture: discoverRoadmapUnionFixture,
  },
  'discover-roadmap-incomplete.schema.json': {
    keys: discoverRoadmapIncompleteKeys,
    fixture: discoverRoadmapIncompleteFixture,
  },
  'forced-handoff-marker.schema.json': {
    keys: forcedHandoffMarkerKeys,
    fixture: forcedHandoffMarkerFixture,
  },
  'idd-merge-execute.schema.json': {
    keys: iddMergeExecuteKeys,
    fixture: iddMergeExecuteFixture,
  },
  'idd-roadmap-audit-execute.schema.json': {
    keys: iddRoadmapAuditExecuteKeys,
    fixture: iddRoadmapAuditExecuteFixture,
  },
  'live-status-digest.schema.json': {
    keys: liveStatusDigestKeys,
    fixture: liveStatusDigestFixture,
  },
  'phase-graph.schema.json': {
    keys: phaseGraphKeys,
    fixture: phaseGraphFixture,
  },
  'issue-authoring-review-input.schema.json': {
    keys: issueAuthoringReviewInputKeys,
    fixture: issueAuthoringReviewInputFixture,
  },
  'distribution-manifest.schema.json': {
    keys: distributionManifestKeys,
    fixture: distributionManifestFixture,
  },
  'distribution-selection.schema.json': {
    keys: distributionSelectionKeys,
    fixture: distributionSelectionFixture,
  },
  'provisional-decision-record.schema.json': {
    keys: provisionalDecisionRecordKeys,
    fixture: provisionalDecisionRecordFixture,
  },
  'provisional-decision.schema.json': {
    keys: provisionalDecisionCommandResultKeys,
    fixture: provisionalDecisionCommandResultFixture,
  },
  'onboarding-hearing-catalog.schema.json': {
    keys: onboardingHearingCatalogKeys,
    fixture: onboardingHearingCatalogFixture,
  },
  'onboarding-hearing-transcript.schema.json': {
    keys: onboardingHearingTranscriptKeys,
    fixture: onboardingHearingTranscriptFixture,
  },
  'policy.schema.json': {
    keys: policyConfigKeys,
    fixture: policyConfigFixture,
  },
  'user-global-config.schema.json': {
    keys: userGlobalConfigKeys,
    fixture: userGlobalConfigFixture,
  },
  'pre-merge-readiness.schema.json': {
    keys: preMergeReadinessKeys,
    fixture: preMergeReadinessFixture,
  },
  'stalled-session-quiet-check.schema.json': {
    keys: stalledSessionQuietCheckKeys,
    fixture: stalledSessionQuietCheckFixture,
  },
};

/**
 * The catalog row (schema file, exported type, owning module) joined with this
 * file's test-only data. The catalog lives in the production audit module so
 * the repository audit never imports a test.
 */
const SCHEMA_TYPE_MAP: readonly SchemaTypeMapping[] = SCHEMA_TYPE_CATALOG.map(
  (entry) => ({ ...entry, ...SCHEMA_TEST_DATA[entry.schemaFile] }),
);

function distributionListingDigest(
  files: readonly { path: string; sha256: string }[],
): string {
  const seenPaths = new Set<string>();
  for (const file of files) {
    if (file.path.length === 0) {
      throw new Error('file path must not be empty');
    }
    if (file.path.startsWith('/')) {
      throw new Error('file path must be relative');
    }
    if (file.path.includes('\\')) {
      throw new Error('file path must use slash separators');
    }
    if (/[\r\n\u2028\u2029]/.test(file.path)) {
      throw new Error('file path must not contain a line terminator');
    }
    if (file.path.split('/').includes('..')) {
      throw new Error('file path must not contain a parent-directory segment');
    }
    if (seenPaths.has(file.path)) {
      throw new Error('file paths must be unique');
    }
    seenPaths.add(file.path);
  }
  const listing = [...files]
    .sort((left, right) =>
      Buffer.compare(
        Buffer.from(left.path, 'utf8'),
        Buffer.from(right.path, 'utf8'),
      ),
    )
    .map((file) => `${file.sha256} ${file.path}\n`)
    .join('');
  const digest = createHash('sha256').update(listing, 'utf8').digest('hex');
  return `sha256:${digest}`;
}

function cloneDistributionManifest(): DistributionManifest {
  return structuredClone(distributionManifestFixture);
}

test('distribution manifest fixture, identity rules, and listing digest are explicit', () => {
  const schema = loadJson('schemas/distribution-manifest.schema.json');
  const context = {
    root: process.cwd(),
    schemaPath: 'schemas/distribution-manifest.schema.json',
  };
  const invalidFixture = loadJson(
    'fixtures/schemas/distribution-manifest.invalid.json',
  );
  const invalidErrorList = validate(invalidFixture, schema, '$', context);
  const invalidErrors = invalidErrorList.join('\n');
  assert.match(invalidErrors, /missing required property "helper"/);
  assert.equal(invalidErrorList.length, 1);

  const { sourceCommit: _sourceCommit, ...withoutSourceCommit } =
    distributionManifestFixture;
  const missingSourceErrors = validate(
    withoutSourceCommit,
    schema,
    '$',
    context,
  ).join('\n');
  assert.match(missingSourceErrors, /missing required property "sourceCommit"/);

  const rootVersion = cloneDistributionManifest();
  Object.assign(rootVersion, { version: '1.0.0' });
  assert.match(
    validate(rootVersion, schema, '$', context).join('\n'),
    /additional property "version" not allowed/,
  );

  const provenanceVersion = cloneDistributionManifest();
  Object.assign(provenanceVersion.components.instructions.provenance, {
    version: '1.0.0',
  });
  assert.match(
    validate(provenanceVersion, schema, '$', context).join('\n'),
    /additional property "version" not allowed/,
  );

  const malformedCommit = cloneDistributionManifest();
  malformedCommit.sourceCommit = 'not-a-commit';
  const malformedCommitErrors = validate(
    malformedCommit,
    schema,
    '$',
    context,
  ).join('\n');
  assert.match(
    malformedCommitErrors,
    /does not match pattern \/\^\[0-9a-f\]\{40\}\$\(\?!\[\\s\\S\]\)\//,
  );

  const commitWithTrailingLineFeed = cloneDistributionManifest();
  commitWithTrailingLineFeed.sourceCommit += '\n';
  assert.match(
    validate(commitWithTrailingLineFeed, schema, '$', context).join('\n'),
    /does not match pattern/,
  );

  const provenanceCommitWithTrailingLineFeed = cloneDistributionManifest();
  provenanceCommitWithTrailingLineFeed.components.instructions.provenance.commit +=
    '\n';
  assert.match(
    validate(provenanceCommitWithTrailingLineFeed, schema, '$', context).join(
      '\n',
    ),
    /does not match pattern/,
  );

  const missingProvenance = cloneDistributionManifest();
  delete (
    missingProvenance.components.instructions as Partial<DistributionComponent>
  ).provenance;
  assert.match(
    validate(missingProvenance, schema, '$', context).join('\n'),
    /missing required property "provenance"/,
  );

  const malformedDigest = cloneDistributionManifest();
  malformedDigest.components.instructions.digest = 'sha256:broken';
  const malformedDigestErrors = validate(
    malformedDigest,
    schema,
    '$',
    context,
  ).join('\n');
  assert.match(
    malformedDigestErrors,
    /does not match pattern \/\^sha256:\[0-9a-f\]\{64\}\$\(\?!\[\\s\\S\]\)\//,
  );

  const digestWithTrailingLineFeed = cloneDistributionManifest();
  digestWithTrailingLineFeed.components.instructions.digest += '\n';
  assert.match(
    validate(digestWithTrailingLineFeed, schema, '$', context).join('\n'),
    /does not match pattern/,
  );

  const fileHashWithTrailingLineFeed = cloneDistributionManifest();
  const firstInstructionFile =
    fileHashWithTrailingLineFeed.components.instructions.files[0];
  assert.ok(firstInstructionFile);
  firstInstructionFile.sha256 += '\n';
  assert.match(
    validate(fileHashWithTrailingLineFeed, schema, '$', context).join('\n'),
    /does not match pattern/,
  );

  const unknownProvenanceKind = cloneDistributionManifest();
  Object.assign(unknownProvenanceKind.components.instructions.provenance, {
    kind: 'unknown',
  });
  assert.match(
    validate(unknownProvenanceKind, schema, '$', context).join('\n'),
    /"unknown" not in enum \[checkout, archive\]/,
  );

  const wrongInstructionsRoot = cloneDistributionManifest();
  wrongInstructionsRoot.components.instructions.location =
    wrongInstructionsRoot.components.instructions.location.replace(
      '/idd-template',
      '/wrong-root',
    );
  const wrongIssueAuthoringRoot = cloneDistributionManifest();
  wrongIssueAuthoringRoot.components.skillBundles['issue-authoring'].location =
    wrongIssueAuthoringRoot.components.skillBundles[
      'issue-authoring'
    ].location.replace('/skills/issue-authoring', '/skills/wrong-root');
  const wrongSpecAuditRoot = cloneDistributionManifest();
  wrongSpecAuditRoot.components.skillBundles['idd-spec-audit'].location =
    wrongSpecAuditRoot.components.skillBundles[
      'idd-spec-audit'
    ].location.replace('/skills/idd-spec-audit', '/skills/wrong-root');
  const instructionsRootWithSuffix = cloneDistributionManifest();
  instructionsRootWithSuffix.components.instructions.location += '/extra';
  const issueAuthoringRootWithSuffix = cloneDistributionManifest();
  issueAuthoringRootWithSuffix.components.skillBundles[
    'issue-authoring'
  ].location += '/extra';
  const specAuditRootWithSuffix = cloneDistributionManifest();
  specAuditRootWithSuffix.components.skillBundles['idd-spec-audit'].location +=
    '/extra';
  const helperLocationWithSuffix = cloneDistributionManifest();
  helperLocationWithSuffix.components.helper.location +=
    '/bin/idd-activation.mjs';
  const hostQueryInLocation = cloneDistributionManifest();
  hostQueryInLocation.components.instructions.location =
    hostQueryInLocation.components.instructions.location.replace(
      'https://github.com/',
      'https://github.com?x/',
    );
  const hostFragmentInLocation = cloneDistributionManifest();
  hostFragmentInLocation.components.instructions.location =
    hostFragmentInLocation.components.instructions.location.replace(
      'https://github.com/',
      'https://github.com#x/',
    );
  const ownerQueryInLocation = cloneDistributionManifest();
  ownerQueryInLocation.components.instructions.location =
    ownerQueryInLocation.components.instructions.location.replace(
      '/kurone-kito/',
      '/kurone-kito?x/',
    );
  const repoFragmentInLocation = cloneDistributionManifest();
  repoFragmentInLocation.components.instructions.location =
    repoFragmentInLocation.components.instructions.location.replace(
      '/idd-skill/',
      '/idd-skill#x/',
    );
  const instructionsLocationWithTrailingLf = cloneDistributionManifest();
  instructionsLocationWithTrailingLf.components.instructions.location += '\n';
  const issueAuthoringLocationWithTrailingCr = cloneDistributionManifest();
  issueAuthoringLocationWithTrailingCr.components.skillBundles[
    'issue-authoring'
  ].location += '\r';
  const specAuditLocationWithTrailingLineSeparator =
    cloneDistributionManifest();
  specAuditLocationWithTrailingLineSeparator.components.skillBundles[
    'idd-spec-audit'
  ].location += '\u2028';
  const helperLocationWithTrailingParagraphSeparator =
    cloneDistributionManifest();
  helperLocationWithTrailingParagraphSeparator.components.helper.location +=
    '\u2029';
  for (const invalidLocation of [
    wrongInstructionsRoot,
    wrongIssueAuthoringRoot,
    wrongSpecAuditRoot,
    instructionsRootWithSuffix,
    issueAuthoringRootWithSuffix,
    specAuditRootWithSuffix,
    helperLocationWithSuffix,
    hostQueryInLocation,
    hostFragmentInLocation,
    ownerQueryInLocation,
    repoFragmentInLocation,
    instructionsLocationWithTrailingLf,
    issueAuthoringLocationWithTrailingCr,
    specAuditLocationWithTrailingLineSeparator,
    helperLocationWithTrailingParagraphSeparator,
  ]) {
    assert.match(
      validate(invalidLocation, schema, '$', context).join('\n'),
      /does not match pattern/,
    );
  }

  const secondCommit = cloneDistributionManifest();
  secondCommit.sourceCommit = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const componentsFor = (manifest: DistributionManifest) => [
    manifest.components.instructions,
    manifest.components.skillBundles['issue-authoring'],
    manifest.components.skillBundles['idd-spec-audit'],
    manifest.components.helper,
  ];
  for (const component of componentsFor(secondCommit)) {
    component.provenance.commit = secondCommit.sourceCommit;
    component.location = component.location.replace(
      /\/[0-9a-f]{40}(?=\/|$)/,
      `/${secondCommit.sourceCommit}`,
    );
  }
  for (const manifest of [distributionManifestFixture, secondCommit]) {
    for (const component of componentsFor(manifest)) {
      assert.equal(component.provenance.commit, manifest.sourceCommit);
      assert.equal(
        component.digest,
        distributionListingDigest(component.files),
      );
      const locationCommit = new URL(component.location).pathname.match(
        /\/(?:tree|blob)\/([0-9a-f]{40})(?:\/|$)/,
      )?.[1];
      assert.equal(locationCommit, manifest.sourceCommit);
    }
  }
  assert.deepEqual(
    validate(distributionManifestFixture, schema, '$', context),
    [],
  );
  assert.deepEqual(validate(secondCommit, schema, '$', context), []);
  assert.notEqual(
    distributionManifestFixture.sourceCommit,
    secondCommit.sourceCommit,
  );

  const fileHash = (bytes: string): string =>
    createHash('sha256').update(bytes, 'utf8').digest('hex');
  assert.equal(
    distributionListingDigest([
      { path: 'b/c', sha256: fileHash('charlie\n') },
      { path: 'a', sha256: fileHash('alpha\n') },
    ]),
    'sha256:f34839f1f9e7e4459a680c822c7a28c21e4281d92c9aa36631a1f2327ce2c169',
  );
  assert.throws(() =>
    distributionListingDigest([
      { path: 'duplicate', sha256: fileHash('one') },
      { path: 'duplicate', sha256: fileHash('two') },
    ]),
  );
  assert.throws(() =>
    distributionListingDigest([{ path: '/absolute', sha256: fileHash('one') }]),
  );
  assert.throws(() =>
    distributionListingDigest([
      { path: 'back\\slash', sha256: fileHash('one') },
    ]),
  );
  assert.throws(() =>
    distributionListingDigest([{ path: 'x/../y', sha256: fileHash('one') }]),
  );
  for (const lineTerminator of ['\n', '\r', '\u2028', '\u2029']) {
    for (const path of [
      `line${lineTerminator}break`,
      `trailing${lineTerminator}`,
    ]) {
      assert.throws(() =>
        distributionListingDigest([{ path, sha256: fileHash('line') }]),
      );
      const manifestWithLineTerminator = cloneDistributionManifest();
      const firstFile =
        manifestWithLineTerminator.components.instructions.files[0];
      assert.ok(firstFile);
      firstFile.path = path;
      assert.match(
        validate(manifestWithLineTerminator, schema, '$', context).join('\n'),
        /does not match pattern/,
      );
    }
  }
  assert.doesNotThrow(() =>
    distributionListingDigest([{ path: 'a..b', sha256: fileHash('one') }]),
  );
});

test('distribution manifest pins component roots and describes identity fields', () => {
  type SchemaNode = {
    description?: string;
    properties?: Record<string, SchemaNode>;
  };
  const schema = loadJson('schemas/distribution-manifest.schema.json') as {
    properties: Record<string, SchemaNode>;
  };
  const rootProperties = schema.properties;
  assert.match(
    rootProperties.sourceCommit.description ?? '',
    /^Proves identity\./,
  );
  const components = rootProperties.components.properties ?? {};
  const helper = components.helper.properties ?? {};
  assert.match(helper.invocation.description ?? '', /^Proves usability only\./);
  const componentSchemas = [
    ['instructions', components.instructions],
    [
      'skillBundles.issue-authoring',
      components.skillBundles.properties?.['issue-authoring'] ?? {},
    ],
    [
      'skillBundles.idd-spec-audit',
      components.skillBundles.properties?.['idd-spec-audit'] ?? {},
    ],
    ['helper', components.helper],
  ] as const;
  for (const [componentName, componentSchema] of componentSchemas) {
    const properties = componentSchema.properties ?? {};
    assert.match(
      properties.location?.description ?? '',
      /^Proves usability only\./,
      `${componentName}.location must describe usability`,
    );
    for (const propertyName of ['provenance', 'files', 'digest']) {
      assert.match(
        properties[propertyName]?.description ?? '',
        /^Proves identity\./,
        `${componentName}.${propertyName} must describe identity`,
      );
    }
  }
  const instructionsComponent =
    distributionManifestFixture.components.instructions;
  const issueAuthoring =
    distributionManifestFixture.components.skillBundles['issue-authoring'];
  const specAudit =
    distributionManifestFixture.components.skillBundles['idd-spec-audit'];
  const helperComponent = distributionManifestFixture.components.helper;
  const pathAfterCommit = (location: string): string | undefined =>
    new URL(location).pathname.match(
      /\/(?:tree|blob)\/[0-9a-f]{40}(\/.*)?$/,
    )?.[1];
  assert.equal(
    pathAfterCommit(instructionsComponent.location),
    '/idd-template',
  );
  assert.equal(
    pathAfterCommit(issueAuthoring.location),
    '/skills/issue-authoring',
  );
  assert.equal(pathAfterCommit(specAudit.location), '/skills/idd-spec-audit');
  assert.equal(pathAfterCommit(helperComponent.location), undefined);
  assert.ok(
    helperComponent.files.some(
      (file) => file.path === helperComponent.invocation.command,
    ),
  );

  const catalogEntry = SCHEMA_TYPE_CATALOG.find(
    (entry) => entry.schemaFile === 'distribution-manifest.schema.json',
  );
  assert.deepEqual(catalogEntry, {
    schemaFile: 'distribution-manifest.schema.json',
    exportedType: 'DistributionManifest (test-local; no runtime type)',
    owningModule:
      'tests/schema-type-reconciliation.test.mts (test-local; no runtime module)',
  });
  assert.deepEqual(
    SCHEMA_OUTPUT_COVERAGE.find(
      (entry) => entry.schema === 'distribution-manifest.schema.json',
    ),
    {
      schema: 'distribution-manifest.schema.json',
      status: 'uncovered',
      reason:
        'no runtime builder for the manifest yet; the listing digest runs only in the test',
    },
  );
});

test('distribution selection schema records the exact resolved-selection contract', () => {
  type SchemaNode = {
    $id?: string;
    $schema?: string;
    title?: string;
    description?: string;
    type?: string | readonly string[];
    enum?: readonly unknown[];
    pattern?: string;
    required?: readonly string[];
    additionalProperties?: boolean;
    properties?: Record<string, SchemaNode>;
    items?: SchemaNode;
  };
  const schema = loadJson(
    'schemas/distribution-selection.schema.json',
  ) as SchemaNode;
  const context = {
    root: process.cwd(),
    schemaPath: 'schemas/distribution-selection.schema.json',
  };
  const properties = schema.properties ?? {};
  const validFixture = loadJson(
    'fixtures/schemas/distribution-selection.valid.json',
  );
  const invalidFixture = loadJson(
    'fixtures/schemas/distribution-selection.invalid.json',
  );
  const validRecord = validFixture as Record<string, unknown>;
  assert.equal(validRecord.verdict, 'session-bound');
  assert.equal(
    (validRecord.session as Record<string, unknown>).binding,
    'bound',
  );
  assert.equal(validRecord.preparation, 'prepared');
  assert.equal(validRecord.source, 'repository-pin');
  assert.ok(validRecord.selected && typeof validRecord.selected === 'object');
  assert.deepEqual(invalidFixture, { ...validRecord, mutation: 'applied' });

  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/distribution-selection.schema.json',
  );
  assert.ok(schema.title);
  assert.ok(schema.description);
  assert.equal(properties.schemaVersion.type, 'integer');
  assert.deepEqual(properties.schemaVersion.enum, [1]);
  assert.deepEqual(
    Object.keys(properties).sort(),
    [...distributionSelectionKeys].sort(),
  );
  // `cause` is optional: it appears only on refused verdicts (#5550).
  assert.deepEqual(
    schema.required,
    distributionSelectionKeys.filter((key) => key !== 'cause'),
  );
  assert.equal(schema.additionalProperties, false);

  const walk = (node: SchemaNode, path: string): void => {
    if (
      node.type === 'object' ||
      (Array.isArray(node.type) && node.type.includes('object'))
    ) {
      assert.equal(node.additionalProperties, false, `${path} must be closed`);
    }
    for (const [name, property] of Object.entries(node.properties ?? {})) {
      assert.ok(
        property.description?.trim(),
        `${path}.${name} needs a description`,
      );
      walk(property, `${path}.${name}`);
    }
    if (node.items) walk(node.items, `${path}[]`);
  };
  walk(schema, '$');

  const verdictValues = [
    'coherent-candidate',
    'distinct-builds',
    'not-verified-usable',
    'pin-preserved',
    'session-bound',
    'migration-required',
    'preparation-missing',
  ];
  assert.deepEqual(properties.verdict.enum, verdictValues);
  for (const value of verdictValues) {
    assert.ok(
      properties.verdict.description?.includes(`\`${value}\``),
      `verdict description must name \`${value}\``,
    );
  }
  assert.ok(properties.verdict.description?.includes('first of the following'));
  assert.deepEqual(properties.preparation.enum, [
    'prepared',
    'preparation-missing',
    'not-applicable',
  ]);
  assert.ok(properties.preparation.description?.includes('not-applicable'));
  assert.deepEqual(properties.compatibility.enum, [
    'compatible',
    'incompatible',
    'unknown',
  ]);
  assert.deepEqual(properties.source.enum, [
    'repository-pin',
    'repository-local',
    'global-current',
    'installed-bundle',
    'legacy-receipt',
    'unknown',
  ]);
  assert.deepEqual(properties.recovery.enum, [
    'none',
    'prepare',
    'migrate',
    'reselect',
  ]);
  assert.deepEqual(properties.receipt.properties?.status.enum, [
    'verified',
    'absent',
    'unsupported-legacy',
    'conflict',
  ]);

  const manifestSchema = loadJson(
    'schemas/distribution-manifest.schema.json',
  ) as SchemaNode;
  assert.deepEqual(
    properties.selected.properties?.sourceCommit,
    manifestSchema.properties?.sourceCommit,
  );
  assert.deepEqual(
    properties.selected.properties?.components,
    manifestSchema.properties?.components,
  );

  for (const repository of [null, 'owner/repo']) {
    assert.deepEqual(
      validate(
        { ...distributionSelectionFixture, repository },
        schema,
        '$',
        context,
      ),
      [],
    );
  }
  for (const repository of ['ownerrepo', 'owner/repo\n']) {
    assert.match(
      validate(
        { ...distributionSelectionFixture, repository },
        schema,
        '$',
        context,
      ).join('\n'),
      /does not match pattern/,
    );
  }

  assert.deepEqual(validate(validFixture, schema, '$', context), []);
  const invalidErrors = validate(invalidFixture, schema, '$', context);
  assert.equal(invalidErrors.length, 1);
  assert.match(invalidErrors.join('\n'), /mutation/);

  const extraRootKey = {
    ...(validFixture as Record<string, unknown>),
    extra: true,
  };
  assert.match(
    validate(extraRootKey, schema, '$', context).join('\n'),
    /additional property "extra" not allowed/,
  );

  const unknownCompatibility: DistributionSelection = structuredClone(
    distributionSelectionFixture,
  );
  unknownCompatibility.compatibility = 'unknown';
  unknownCompatibility.previousVerifiedSet = structuredClone(
    distributionSelectionFixture.selected,
  );
  assert.deepEqual(validate(unknownCompatibility, schema, '$', context), []);

  assert.ok(properties.verdict.description?.includes('mixed commits'));
  assert.ok(properties.verdict.description?.includes('mismatched'));
  assert.ok(properties.verdict.description?.includes('unknown'));
  assert.ok(properties.compatibility.description?.includes('unknown'));
  assert.ok(
    properties.previousVerifiedSet.description?.includes('previousVerifiedSet'),
  );
  assert.ok(properties.previousVerifiedSet.description?.includes('unknown'));
  assert.ok(
    properties.session.properties?.binding.description?.includes(
      'session-bound',
    ),
  );
  assert.ok(
    properties.session.properties?.binding.description?.includes('bound'),
  );
  for (const token of [
    'repository-pin',
    'repository-local',
    'legacy-receipt',
  ]) {
    assert.ok(properties.source.description?.includes(token));
  }
  const rule14AllowedVerdicts = properties.source.description?.match(
    /one of the allowed (.+?) verdicts \(rule 14\)/u,
  )?.[1];
  assert.ok(rule14AllowedVerdicts, 'rule 14 allowed-verdict clause exists');
  assert.deepEqual(rule14AllowedVerdicts.split(/, (?:or )?/u), [
    'pin-preserved',
    'session-bound',
    'preparation-missing',
    'migration-required',
    'not-verified-usable',
  ]);
  for (const token of ['prepare', 'reselect', 'migrate']) {
    assert.ok(properties.recovery.description?.includes(token));
  }
  for (const token of ['incompatible', 'compatible', 'selected']) {
    assert.ok(properties.compatibility.description?.includes(token));
  }
  for (const token of ['unsupported-legacy', 'conflict']) {
    assert.ok(properties.receipt.description?.includes(token));
  }
  assert.ok(properties.packageVersion.description?.includes('distinct-builds'));

  assert.deepEqual(
    SCHEMA_TYPE_CATALOG.find(
      (entry) => entry.schemaFile === 'distribution-selection.schema.json',
    ),
    {
      schemaFile: 'distribution-selection.schema.json',
      exportedType: 'DistributionSelection (test-local; no runtime type)',
      owningModule:
        'tests/schema-type-reconciliation.test.mts (test-local; no runtime module)',
    },
  );
  assert.deepEqual(
    SCHEMA_OUTPUT_COVERAGE.find(
      (entry) => entry.schema === 'distribution-selection.schema.json',
    ),
    {
      schema: 'distribution-selection.schema.json',
      status: 'uncovered',
      reason:
        'no runtime builder for the selection report yet; the resolver children add it',
    },
  );
});

test('commands accepts an optional pre-push-validate-windows string (#5417)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const withEntry = (value: unknown) => ({
    ...policyConfigFixture,
    commands: {
      ...policyConfigFixture.commands,
      'pre-push-validate-windows': value,
    },
  });
  assert.deepEqual(
    validate(withEntry('node scripts/idd-load-gate.mjs'), schema),
    [],
  );
  assert.notDeepEqual(validate(withEntry(''), schema), []);
});

test('policy schema accepts only boolean dangerouslyAutoDecide values (#4529)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const value of [true, false]) {
    assert.deepEqual(
      validate(
        { ...policyConfigFixture, dangerouslyAutoDecide: value },
        schema,
      ),
      [],
      `expected ${String(value)} to validate`,
    );
  }
  for (const value of ['true', 1, null]) {
    assert.ok(
      validate({ ...policyConfigFixture, dangerouslyAutoDecide: value }, schema)
        .length > 0,
      `expected ${String(value)} to be rejected`,
    );
  }
});

test('user-global schema rejects dangerouslyAutoDecide in the base and overrides (#4529)', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: process.cwd(),
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  assert.ok(
    validate({ dangerouslyAutoDecide: true }, schema, '$', context).length > 0,
    'expected the user-global base to reject the repository-only key',
  );
  assert.ok(
    validate(
      {
        overrides: [
          {
            match: { repo: 'owner/repo' },
            config: { dangerouslyAutoDecide: true },
          },
        ],
      },
      schema,
      '$',
      context,
    ).length > 0,
    'expected user-global overrides to reject the repository-only key',
  );
});

test('user-global schema rejects standingApprovals in the base and overrides (#4886)', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: process.cwd(),
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const standingApprovals = { split: { enabled: true } };
  assert.ok(
    validate({ standingApprovals }, schema, '$', context).length > 0,
    'expected the user-global base to reject the repository-owned key',
  );
  assert.ok(
    validate(
      {
        overrides: [
          {
            match: { repo: 'owner/repo' },
            config: { standingApprovals },
          },
        ],
      },
      schema,
      '$',
      context,
    ).length > 0,
    'expected user-global overrides to reject the repository-owned key',
  );
});

const fullAutoDecide = {
  decisionIssue: { enabled: true },
  runtimeQuestion: { enabled: false },
  authoringChoice: { enabled: true },
  worktreeRemnant: { enabled: true, quietWindow: 'PT2H' },
  b1Leftover: { enabled: false },
  maxPendingConfirmations: 10,
  maxDecisionsPerClaim: 3,
  confirmationLabelName: 'status:needs-confirmation',
};

test('policy schema accepts the full autoDecide object and the cap bounds (#4956)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const accepted: Record<string, unknown>[] = [
    fullAutoDecide,
    {},
    { maxPendingConfirmations: 1, maxDecisionsPerClaim: 1 },
    { maxPendingConfirmations: 100, maxDecisionsPerClaim: 20 },
    { worktreeRemnant: { quietWindow: 'P1DT30M' } },
    { confirmationLabelName: ' needs confirmation ' },
  ];
  for (const autoDecide of accepted) {
    assert.deepEqual(
      validate({ ...policyConfigFixture, autoDecide }, schema),
      [],
      `expected ${JSON.stringify(autoDecide)} to validate`,
    );
  }
});

test('policy schema rejects malformed autoDecide values (#4956)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  // Each class repeats the unknown-key and boolean enabled rules (#4990).
  const autoDecideClasses = [
    'decisionIssue',
    'runtimeQuestion',
    'authoringChoice',
    'worktreeRemnant',
    'b1Leftover',
  ];
  const autoDecideProperties = (
    schema as {
      properties: {
        autoDecide: { properties: Record<string, { type?: unknown }> };
      };
    }
  ).properties.autoDecide.properties;
  assert.deepEqual(
    Object.keys(autoDecideProperties).filter(
      (key) => autoDecideProperties[key].type === 'object',
    ),
    autoDecideClasses,
    'every object-typed autoDecide property is a listed class',
  );
  const rejected: Record<string, unknown>[] = [
    ...autoDecideClasses.flatMap((cls) => [
      { ...fullAutoDecide, [cls]: { enabled: false, extra: 1 } },
      { ...fullAutoDecide, [cls]: { enabled: 'true' } },
    ]),
    { ...fullAutoDecide, otherClass: { enabled: true } },
    { ...fullAutoDecide, b1Leftover: { enabled: true, quietWindow: 'PT2H' } },
    { ...fullAutoDecide, worktreeRemnant: { quietWindow: 'PT0S' } },
    { ...fullAutoDecide, worktreeRemnant: { quietWindow: 'P0DT0H' } },
    { ...fullAutoDecide, worktreeRemnant: { quietWindow: '2h' } },
    { ...fullAutoDecide, maxPendingConfirmations: 0 },
    { ...fullAutoDecide, maxPendingConfirmations: 101 },
    { ...fullAutoDecide, maxPendingConfirmations: 2.5 },
    { ...fullAutoDecide, maxDecisionsPerClaim: 0 },
    { ...fullAutoDecide, maxDecisionsPerClaim: 21 },
    { ...fullAutoDecide, maxDecisionsPerClaim: 2.5 },
    { ...fullAutoDecide, confirmationLabelName: '' },
    { ...fullAutoDecide, confirmationLabelName: '   ' },
  ];
  for (const autoDecide of rejected) {
    assert.ok(
      validate({ ...policyConfigFixture, autoDecide }, schema).length > 0,
      `expected ${JSON.stringify(autoDecide)} to be rejected`,
    );
  }
  assert.ok(
    validate({ ...policyConfigFixture, autoDecide: true }, schema).length > 0,
    'expected a non-object autoDecide to be rejected',
  );
});

test('user-global schema rejects autoDecide in the base and overrides (#4956)', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: process.cwd(),
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const autoDecide = { decisionIssue: { enabled: true } };
  assert.ok(
    validate({ autoDecide }, schema, '$', context).length > 0,
    'expected the user-global base to reject the repository-only key',
  );
  assert.ok(
    validate(
      {
        overrides: [
          {
            match: { repo: 'owner/repo' },
            config: { autoDecide },
          },
        ],
      },
      schema,
      '$',
      context,
    ).length > 0,
    'expected user-global overrides to reject the repository-only key',
  );
});

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------

function loadSchema(entry: SchemaTypeMapping): SchemaObject {
  return loadJson(`schemas/${entry.schemaFile}`) as SchemaObject;
}

// ---------------------------------------------------------------------------
// Catalog join — the audit owns the live directory sweep.
// ---------------------------------------------------------------------------

// SCHEMA-TYPE-CATALOG in scripts/repository-schema-audit.mjs (#3751) fails when
// a schemas/*.schema.json file is unmapped, a mapped file is missing or
// duplicated, or schemas/ holds a stray non-schema file. What stays here is the
// join between that catalog and this file's test-only data.

test('every catalog schema file has test data and no test data is stale', () => {
  assert.deepEqual(
    Object.keys(SCHEMA_TEST_DATA).sort(),
    SCHEMA_TYPE_CATALOG.map((entry) => entry.schemaFile).sort(),
    'SCHEMA_TEST_DATA and SCHEMA_TYPE_CATALOG must name the same schema files',
  );
});

// ---------------------------------------------------------------------------
// Per-schema reconciliation.
// ---------------------------------------------------------------------------

for (const entry of SCHEMA_TYPE_MAP) {
  const context = {
    root: process.cwd(),
    schemaPath: `schemas/${entry.schemaFile}`,
  };

  test(`${entry.schemaFile}: schema keywords are validator-supported (gaps pinned)`, () => {
    // Sort both sides: the pinned SET stays strict while key-traversal
    // order inside the validator cannot make the pin brittle.
    const errors = [
      ...checkSchemaKeywords(loadSchema(entry), '$', context),
    ].sort();
    assert.deepEqual(errors, [...(entry.knownKeywordGaps ?? [])].sort());
  });

  test(`${entry.schemaFile}: canonical ${entry.exportedType} fixture validates against the schema`, () => {
    const errors = [
      ...validate(entry.fixture, loadSchema(entry), '$', context),
    ].sort();
    assert.deepEqual(errors, [...(entry.knownValidationGaps ?? [])].sort());
  });

  test(`${entry.schemaFile}: top-level properties match the ${entry.exportedType} key list`, () => {
    const schema = loadSchema(entry);
    const schemaKeys = Object.keys(schema.properties ?? {}).sort();
    const typeKeys = [...entry.keys].sort();
    assert.deepEqual(
      schemaKeys,
      typeKeys,
      `top-level key drift between schemas/${entry.schemaFile} and ${entry.exportedType} (${entry.owningModule}) — update the schema, the type, or the SCHEMA_TYPE_MAP key list together`,
    );
  });

  test(`${entry.schemaFile}: schema required keys are a subset of the key list`, () => {
    const schema = loadSchema(entry);
    const keySet = new Set<string>(entry.keys);
    const missing = (schema.required ?? []).filter((key) => !keySet.has(key));
    assert.deepEqual(
      missing,
      [],
      `schemas/${entry.schemaFile} requires key(s) absent from the ${entry.exportedType} key list: ${missing.join(', ')}`,
    );
  });
}

// ---------------------------------------------------------------------------
// Extra structural checks.
// ---------------------------------------------------------------------------

test('provisional-decision.schema.json: a planned result with non-null plan values validates', () => {
  const fixture = provisionalDecisionPlannedResultFixture;
  const { plan } = fixture;
  const schemaPath = 'schemas/provisional-decision.schema.json';

  // `satisfies ProvisionalDecisionCommandResult` is enforced by typecheck; the
  // assertions below keep the fixture from quietly regressing to null values.
  for (const [name, value] of Object.entries({
    locatedDecision: plan.locatedDecision,
    existingRecord: plan.existingRecord,
    pullRequest: plan.pullRequest,
    mergeCommitSha: plan.pullRequest.mergeCommitSha,
    authorLogin: plan.history.comments[0].authorLogin,
    commentId: plan.verifiedClaimLineage[0].commentId,
  })) {
    assert.notEqual(value, null, `${name} must be populated`);
    assert.notEqual(value, undefined, `${name} must be populated`);
  }
  assert.equal(fixture.recordId, plan.candidateRecord.recordId);
  assert.equal(fixture.commentUrl, plan.existingRecord.commentUrl);
  assert.deepEqual(
    validate(fixture, loadJson(schemaPath), '$', {
      root: process.cwd(),
      schemaPath,
    }),
    [],
  );
});

test('phase-graph canonical fixture passes referential-integrity validation', () => {
  assert.deepEqual(validatePhaseGraph(phaseGraphFixture), []);
});

test('compile-time key-exhaustiveness witnesses hold', () => {
  // The interesting work happens at `pnpm run typecheck`: each witness
  // collapses to `false` when its key list stops covering `keyof` the
  // exported type. This runtime pass just keeps the witnesses observable
  // in the suite output.
  for (const [name, witness] of Object.entries(exhaustivenessWitnesses)) {
    assert.equal(witness, true, `${name}: exhaustiveness witness must hold`);
  }
});

test('ci.serverSideGate is an optional boolean in the pre-merge-readiness schema (#5739)', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json') as {
    properties: {
      ci: {
        required: string[];
        properties: Record<string, { type?: string }>;
      };
    };
  };
  const ci = schema.properties.ci;
  assert.equal(ci.properties.serverSideGate?.type, 'boolean');
  assert.equal(ci.required.includes('serverSideGate'), false);
  const withField = (value: unknown) => ({
    ...preMergeReadinessFixture,
    ci: { ...preMergeReadinessFixture.ci, serverSideGate: value },
  });
  assert.deepEqual(validate(preMergeReadinessFixture, schema), []);
  assert.deepEqual(validate(withField(false), schema), []);
  assert.notDeepEqual(validate(withField('no'), schema), []);
});
