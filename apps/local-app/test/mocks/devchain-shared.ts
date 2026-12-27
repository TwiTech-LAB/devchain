// Jest-only shim for @devchain/shared.
//
// The real @devchain/shared package is published as ESM, which Jest (CJS) in local-app
// can't import without additional ESM configuration. For tests, we re-export the same
// implementations directly from the workspace TypeScript sources.

export * from '../../../../packages/shared/src/live-questions';
export { EnvVarsSchema } from '../../../../packages/shared/src/schemas/env-vars';
export { ROUTED_BINDING_STATES } from '../../../../packages/shared/src/remote-routing';
export { HOW_IT_WORKS_TAG } from '../../../../packages/shared/src/template-guide';
export { OPERATOR_BRIEFING } from '../../../../packages/shared/src/operator-briefing';
export {
  CLAUDE_LAUNCH_SETTINGS_MAX_BYTES,
  DEFAULT_CLAUDE_LAUNCH_SETTINGS_JSON,
  validateClaudeLaunchSettingsJson,
  type ClaudeLaunchSettingsValidationResult,
} from '../../../../packages/shared/src/schemas/claude-launch-settings';
export {
  ExportSchema,
  ManifestSchema,
  PresetTeamConfigsSchema,
  presetNameKey,
  firstPresetTeamEntries,
} from '../../../../packages/shared/src/schemas/export-schema';
export {
  PROJECT_REPLICA_VERSION,
  PROJECT_REPLICA_SETTING_KEYS,
  PROJECT_REPLICA_LIVE_SETTING_KEYS,
  ProjectReplicaScopeSchema,
  ProjectReplicaV1Schema,
  ProjectReplicaLiveTablesSchema,
  ProjectReplicaAttachTablesSchema,
  ProjectReplicaDetachTablesSchema,
  ProjectReplicaPreflightErrorSchema,
  ReplicaProviderSettingsRowSchema,
  ReplicaExternalTaskLinkRowSchema,
  ReplicaExternalLinkReceiptRowSchema,
  PROJECT_REPLICA_CONTENT_TYPE,
  ProjectReplicaIdSetsSchema,
  ProjectReplicaChangesSchema,
  ProjectReplicaImportResultSchema,
} from '../../../../packages/shared/src/schemas/project-replica';

export {
  parseSemVer,
  isValidSemVer,
  compareSemVer,
  isGreaterThan,
  isLessThan,
  isEqual,
  sortVersions,
  getLatestVersion,
  formatSemVer,
} from '../../../../packages/shared/src/utils/semver';

export { HostResolver } from '../../../../packages/shared/src/host-resolver';

export {
  TUNNEL_PROTOCOL_VERSION_PUSH,
  SUPPORTED_TUNNEL_PROTOCOL_VERSIONS,
  TUNNEL_PUSH_FRAME_TYPE,
  TUNNEL_PUSH_FRAME_VERSION,
  isSupportedTunnelProtocolVersion,
  isPushCapableTunnelProtocolVersion,
  isTunnelPushFrame,
  MOBILE_PUSH_TOPIC_ID_SEGMENT,
  MOBILE_PUSH_TOPIC_ALLOWLIST,
  isAllowlistedTunnelPushTopic,
  TUNNEL_CONTROL_FRAME_TYPE,
  TUNNEL_CONTROL_FRAME_VERSION,
  isTunnelControlFrame,
  isTunnelLivenessQueryFrame,
  isTunnelLivenessResultFrame,
  isTunnelWorkspaceModeCommandFrame,
  isTunnelWorkspaceModeResultFrame,
  isOperatorLinkHash,
  isOperatorLinkInstanceId,
  operatorHomeReference,
  isOperatorLinkReady,
  OPERATOR_TOKEN_PREFIX,
  OPERATOR_TOKEN_PATTERN,
  OPERATOR_TOKEN_REFUSAL,
  readOperatorBearerToken,
  OPERATOR_LINK_ID_PATTERN,
  OPERATOR_LINK_PATH_PREFIX,
  OPERATOR_LINK_MEMBER_LIMIT,
  operatorLinkPathSuffix,
  formatOperatorResultId,
  readOperatorResultOwner,
  readOperatorCallTarget,
  OPERATOR_DISCOVERY_METHODS,
  isRepeatSafeOperatorMessage,
  redactOperatorCall,
  OPERATOR_CALL_TOOL_NAMES,
  isOperatorCallTool,
  isOperatorRecord,
  isOperatorHeaderRecord,
  isTunnelOperatorLinkResultFrame,
  isTunnelOperatorLinkStoppedFrame,
  isTunnelOperatorLinkStatusQueryFrame,
  isTunnelOperatorLinkStatusResultFrame,
  type OperatorLinkMember,
  type TunnelOperatorLinkStoppedFrame,
  type TunnelOperatorLinkStatusQueryFrame,
  type TunnelOperatorLinkStatusResultFrame,
  isTunnelOperatorRequestFrame,
  isTunnelOperatorAnswerFrame,
  OPERATOR_SEALED_VERSION,
  OPERATOR_SEALED_PATH_SUFFIX,
  OPERATOR_INFLIGHT_CAP,
  OPERATOR_RELAY_TIMEOUT_MS,
  OPERATOR_RID_BYTES,
  TUNNEL_OPERATOR_SEALED_FRAME_TYPE,
  TUNNEL_OPERATOR_SEALED_FRAME_VERSION,
  OPERATOR_UNKNOWN_HELPER,
  OPERATOR_LINK_NOT_FOUND,
  operatorTargetRequiredRefusal,
  OPERATOR_HOME_RECIPIENT,
  operatorSealedPath,
  isOperatorHelperKid,
  isOperatorRecipient,
  isOperatorSealedRequest,
  isOperatorHomeOfflineAnswer,
  isOperatorHomeOnlineAnswer,
  isTunnelOperatorSealedRequestFrame,
  isTunnelOperatorSealedAnswerFrame,
  type OperatorFallbackContext,
  type OperatorSealedRequest,
  type OperatorSealedEnrollRequest,
  type OperatorHomeOfflineAnswer,
  type OperatorHomeOnlineAnswer,
  type TunnelOperatorSealedRequestFrame,
  type TunnelOperatorSealedAnswerFrame,
  isOperatorForwardedRequestHeader,
  isOperatorForwardedAnswerHeader,
  TUNNEL_OPERATOR_FRAME_TYPE,
  TUNNEL_OPERATOR_FRAME_VERSION,
  OPERATOR_PROGRESS_CAPABILITY,
  OPERATOR_PROGRESS_MCP_PATH,
  OPERATOR_PROGRESS_SCOPE,
  isOperatorProgressCapability,
  TUNNEL_OPERATOR_PROGRESS_FRAME_TYPE,
  OPERATOR_PROGRESS_REQUEST_HEADERS,
  type TunnelOperatorProgressRequestFrame,
  isTunnelOperatorProgressRequestFrame,
  TUNNEL_VIEWPORT_FRAME_TYPE,
  TUNNEL_VIEWPORT_FRAME_VERSION,
  isTunnelViewportFrame,
  isViewportBody,
  isViewportCursor,
  isMobileViewportSseEvent,
  MOBILE_VIEWPORT_SSE_EVENT,
  MOBILE_VIEWPORT_SSE_PATH_TEMPLATE,
  mobileViewportSsePath,
} from '../../../../packages/shared/src/tunnel-protocol';

export {
  X25519_PRIVATE_KEY_BYTES,
  X25519_PUBLIC_KEY_BYTES,
  E2EE_KID_BYTES,
  deriveKid,
  generateX25519KeyPair,
  fromX25519PrivateKey,
  type E2eeKeyPair,
} from '../../../../packages/shared/src/e2ee/keypair';

export {
  bytesToBase64,
  base64ToBytes,
  bytesToBase64Url,
  base64UrlToBytes,
  isBase64UrlBytes,
  InvalidBase64Error,
} from '../../../../packages/shared/src/e2ee/base64';

// Envelope shape + typed errors + the seal/open service (Phase 2 RPC lane). The
// service's ESM-internal `./aad.js` / `./base64.js` / `./envelope.js` specifiers are
// rewritten by the `.js`-strip moduleNameMapper in this app's jest config.
export {
  E2EE_KEY_BYTES,
  E2EE_NONCE_BYTES,
  E2EE_ENVELOPE_VERSION,
  E2EE_ALG_XCHACHA20POLY1305,
  E2eeError,
  E2eeMalformedEnvelopeError,
  E2eeUnsupportedVersionError,
  E2eeUnsupportedAlgError,
  E2eeUnknownKeyError,
  E2eeAuthenticationError,
  E2eeInvalidKeyError,
  isE2eeEnvelope,
  type E2eeEnvelope,
  type E2eeContext,
  type E2eeKeyProvider,
  type SealKey,
  type KeyLookup,
  type RandomBytes,
} from '../../../../packages/shared/src/e2ee/envelope';
export { buildAad } from '../../../../packages/shared/src/e2ee/aad';
export { CryptoEnvelopeService } from '../../../../packages/shared/src/e2ee/crypto-envelope.service';

export {
  E2EE_SHARED_KEY_BYTES,
  E2EE_HKDF_INFO,
  OPERATOR_E2EE_HKDF_INFO,
  E2EE_HKDF_SALT,
  PAIRING_SECRET_BYTES,
  PAIRING_MAC_BYTES,
  deriveSharedKey,
  deriveOperatorSharedKey,
  buildPairingTranscript,
  buildOperatorEnrollTranscript,
  computePairingMac,
  verifyPairingMac,
  type PairingTranscriptInput,
  type OperatorEnrollTranscriptInput,
} from '../../../../packages/shared/src/e2ee/key-exchange';

export {
  OPERATOR_HELPER_NAME,
  OPERATOR_HELPER_PROFILE_DIRNAME,
  OPERATOR_HELPER_OFFER_VERSION,
  OPERATOR_HELPER_STATES,
  operatorRequestContext,
  operatorAnswerContext,
  generateOperatorRequestId,
  createOperatorEnvelopeService,
  readOperatorEnrollPublicKey,
  isOperatorKeyIdentity,
  isOperatorVmDirectory,
  normalizeHttpBaseUrl,
  encodeOperatorHelperOffer,
  parseOperatorHelperOffer,
  type OperatorHelperOffer,
  type OperatorEnrollPlaintext,
  type OperatorCallPlaintext,
  type OperatorCallAnswer,
  type OperatorHelperStateAnswer,
  type OperatorVmDirectory,
  type OperatorTimestampRefusal,
  type OperatorReplayRefusal,
  type OperatorSealedRefusal,
} from '../../../../packages/shared/src/e2ee/operator';
export {
  OperatorReplayChecker,
  computeOperatorRetryTimestamp,
  type OperatorReplayCutoffStore,
  type OperatorReplayCheckerOptions,
  type OperatorReplayDecision,
} from '../../../../packages/shared/src/e2ee/operator-replay';

export {
  isE2eeVerified,
  reconcilePeerKey,
  markVerifiedViaSafetyNumber,
  type E2eeTrustStatus,
  type E2eeVerificationMethod,
  type E2eeAdoptionMethod,
  type E2eeTrustRecord,
  type IncomingPeerKey,
} from '../../../../packages/shared/src/e2ee/trust';

export {
  E2EE_SAFETY_NUMBER_GROUPS,
  deriveSafetyNumber,
} from '../../../../packages/shared/src/e2ee/safety-number';

export {
  E2EE_NEGOTIATION_VERSION,
  WORKSPACE_SUPPORT_VERSION,
  isE2eeCapability,
  isCapable,
  negotiateE2ee,
  buildE2eeCapability,
  buildWorkspaceSupportCapability,
  isWorkspaceSupportCapability,
  type E2eeCapability,
  type WorkspaceSupportCapability,
  type E2eeNegotiationMode,
  type E2eeNegotiationReason,
  type E2eeNegotiationResult,
} from '../../../../packages/shared/src/e2ee/negotiation';

export * from '../../../../packages/shared/src/schemas/host-skill-settings';
export * from '../../../../packages/shared/src/schemas/provider-clis';

export * from '../../../../packages/shared/src/schemas/host-provider-clis';

export * from '../../../../packages/shared/src/schemas/provider-usage';

export * from '../../../../packages/shared/src/schemas/host-vault';
export * from '../../../../packages/shared/src/schemas/host-integrations';

export * from '../../../../packages/shared/src/operator-progress-policy';
export {
  buildAllowlist as buildOperatorAllowlist,
  parseIp as parseOperatorIp,
  InvalidOperatorAddress,
  operatorProgressIpAllowed,
  type IpAddress,
} from '../../../../packages/shared/src/operator-ip';
export * from '../../../../packages/shared/src/operator-progress-read';
export * from '../../../../packages/shared/src/operator-grant';
export * from '../../../../packages/shared/src/operator-permission-policy';
export * from '../../../../packages/shared/src/operator-scoped';
