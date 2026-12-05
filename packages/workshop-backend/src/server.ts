import { RpcStub, RpcTarget, newHttpBatchRpcResponse, newWebSocketRpcSession,
  type RpcSessionOptions } from "capnweb";
import { validateRpc } from "capnweb-validate";
import { importJWK, jwtVerify, type JWK, type JWTPayload } from "jose";
import { PublicApi, ROUTER_TAG_PROBE_PATH, VERSION_PATH, type CybernestConnectionBootstrapApi, type CybernestConnectionProofResult, AuthenticatedApi, Overseer, WorkspaceMetadataWithTimestamps, AiChatAuthorInfo, RedactedAiModelConfig, AiGatewayInfo, ModelKind, ConnectedAccountsSubscriber, ConnectedAccountsFilter, GatekeeperVendorFilter, ObserverConfigCallback, BlueprintLibrarySummary, BlueprintPublicInfo, BlueprintUserSummary, BlueprintBindingAssignment, AgentSpawnerConfig, WorkpieceId, BLUEPRINT_SCREENSHOT_PATH_PREFIX, BLUEPRINT_SCREENSHOT_R2_PREFIX, blueprintScreenshotUrl, ServerConfig, CloudflareUsageInfo, CloudflareAccountOption, LoginAttempt, GatekeeperAppInfo, AdminApi, GatekeeperVendorInfo, OutputFormatOffer, ListOutputsResult, UserDirectoryRecord, createOpenWorkspaceError, getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, AUTH_ERROR_CODES, createAuthError, ConnectFlowStart, NotificationSubscriber, NotificationMute, WebPushSubscription, type UnreadStateSubscriber, AdminVia } from '@gadgets/workshop-shared/api';
import type { UiFeatureFlags } from "@gadgets/workshop-shared/feature-flags";
import type { OutputsSubscriber, OwnBlueprintsSubscriber, UnreadStateScope, UserPreferencesUpdate, UserPreferencesSubscriber, WorkspaceHooksSubscriber, WorkspaceSummarySubscriber, WorkspacesSubscriber } from "@gadgets/workshop-shared/api";
import { backendVersion, getServerConfig } from "./deployment-config.js";
import { isDeploymentAdmin, isPasswordAuthEnabled, getAuthGatekeeperAllowlist } from "./auth/config.js";
import { getAuthVendorBinding } from "./auth/auth-vendors.js";
import { getUsageInfo } from "./ai-gateway-billing/limits/usage-checker.js";
import { listConnectedAccounts, selectAccount } from "./ai-gateway-billing/cloudflare/connection-service.js";
import { PendingLogin, LoginConnectCallbackImpl, EXPIRED_MESSAGE } from "./auth/login-flow.js";
import { hashPresentedSecret, newSecretToken } from "./connect-handoff.js";
import { deploymentOutputForBlueprint, listFormatOffers, readAdminConfig } from "./admin-config.js";

// Re-export the optional-feature Durable Objects + entrypoints so they can be bound in wrangler.
export { PendingLogin, LoginConnectCallbackImpl };
import { GatekeeperUiFrame, GatekeeperUserSelection } from "@gadgets/workshop-shared/gatekeeper";
import { DecisionModelGatekeeper, LanguageModelGatekeeper } from "./ai-models";
import { getGatewayModels } from "./ai-gateway.js";
import { AdminSettings, AdminApiImpl } from "./admin-settings.js";
import { blueprintContentKey, buildBlueprintArchiveStream, sanitizeBlueprintOutput, parseBlueprintArchive, randomBlueprintId } from "./blueprint-archive.js";
import { BlueprintKvRecord, listFeaturedBlueprintsFromKv, readBlueprintKvRecord } from "./storage-schema/blueprints-kv.js";
import { GatekeeperConnectCallbackImpl, GatekeeperUserSelectionExchangeImpl, normalizeUsername, UserDurableObject,
  CLOUDFLARE_VENDOR_ID, type ManagerKnowledgePreflightResult } from "./user";
import { OverseerDurableObject, GatekeeperLoopback, CodeModeTailLoopback, AgentSpawnerGatekeeper, GatekeeperHookLoopback, GadgetTailLoopback, AgentSelfLoopback } from "./overseer";
import { FetchLoopback } from "./fetch-loopback";
import { UserDirectoryDurableObject } from "./user-directory.js";
import { AdminAuditDurableObject } from "./admin-audit.js";
import { RpcStub as NativeRpcStub, WorkerEntrypoint } from "cloudflare:workers";
import { recordAnalytics } from "./analytics";
import { handleClientErrorRequest } from "./client-errors.js";
import { verifyCfAccessJwt } from "./access.js";
import { resolveUiFeatureFlags } from "./feature-flags";
import { serveSiteLogo, SITE_LOGO_PATH } from "./site-logo.js";
import { createWorkshopLogger } from "./observability";
import { deployServiceInstall, routerVersionTag } from "./deployment-updates.js";
import { retryOnDoReset, wrapDoStubForTelemetry } from "./do-retry";
import { deviceSessionCallback } from "./auth/device-session-callback.js";
import { serveWorkshopPage } from "./ui-variant.js";

const logger = createWorkshopLogger("workshop.server");

// Set once we've asked the AdminSettings DO to install the bundled blueprints (see the
// fetch handler), so later requests skip the call. The DO holds the real answer.
let bundledBlueprintInstallStarted = false;

// The router version tag this isolate last reported to the AdminSettings DO, when, and the report
// itself, settling once the DO has recorded it (see the fetch handler), so a request repeating the
// tag skips the call. The DO keeps whichever report reaches it last, from any isolate, so a repeat
// is skipped only for ROUTER_TAG_REPORT_INTERVAL_MS: then this isolate reports again, replacing an
// older tag another isolate's late report stored.
let routerTagReport: { tag: string, at: number, recorded: Promise<void> } | undefined;
const ROUTER_TAG_REPORT_INTERVAL_MS = 60_000;

const USER_SEARCH_POLICY_CACHE_TTL_MS = 30_000;

function publicBlueprintInfo(id: string, metadata: BlueprintPublicInfo['metadata']): BlueprintPublicInfo {
  return {
    id,
    metadata,
    screenshotUrl: blueprintScreenshotUrl(id, metadata),
  };
}

// Re-export entrypoint types from ai-models.ts.
export { DecisionModelGatekeeper, LanguageModelGatekeeper };

// Re-export entrypoint types from admin-settings.ts.
export { AdminSettings };

// Re-export the deployment-wide user directory Durable Object.
export { UserDirectoryDurableObject };

// Re-export the deployment-wide admin audit log Durable Object.
export { AdminAuditDurableObject };

// Re-export entrypoint types from user.ts.
export { UserDurableObject, GatekeeperConnectCallbackImpl, GatekeeperUserSelectionExchangeImpl };

// Private Manager-scoped capability view. The bridge only needs the installation check; the
// User DO and the custom account keep the rest of the capability opaque and forward it unchanged.
interface ManagerKnowledgeCapability extends WorkerEntrypoint {
  assertBoundTo(managerId: string): Promise<"cybernest-knowledge-read-v1">;
}

interface ManagerKnowledgeBronzeWriter extends WorkerEntrypoint {
  assertBoundTo(managerId: string):
      | "cybernest-knowledge-bronze-write-v2"
      | Promise<"cybernest-knowledge-bronze-write-v2">;
  saveWorkNote(input: unknown): Promise<unknown>;
  workNoteStatus(input: unknown): Promise<unknown>;
  openWorkNote(input: unknown): Promise<unknown>;
  recallWorkWiki(input: unknown): Promise<unknown>;
  verifyWorkWikiUse(input: unknown): Promise<unknown>;
}

type ManagerKnowledgeSourceReaderProps = Readonly<{ managerId: string }>;
/**
 * Native RPC entrypoint used by Core to install a Manager-bound Knowledge account in the OS.
 * This is intentionally separate from the HTTP Manager endpoint: Core supplies the opaque
 * capability, and the OS never reconstructs authority from a header or a user-provided ID.
 */
@validateRpc()
export class ManagerKnowledgeBridge extends WorkerEntrypoint<Env> {
  async inspectManagerKnowledge(managerId: string): Promise<ManagerKnowledgePreflightResult> {
    if (!CYBERNEST_MANAGER_UUID.test(managerId)) {
      return { ok: false, code: "permission_denied" };
    }

    const userId = this.ctx.exports.UserDurableObject.idFromName(managerId);
    const user = this.ctx.exports.UserDurableObject.get(userId);
    return user.inspectManagerKnowledge(managerId);
  }

  async ensureManagerKnowledge(
    managerId: string,
    capability: Fetcher<ManagerKnowledgeCapability>,
  ): Promise<void> {
    if (!CYBERNEST_MANAGER_UUID.test(managerId)) {
      throw new TypeError("Manager ID must be a UUID.");
    }

    const userId = this.ctx.exports.UserDurableObject.idFromName(managerId);
    const user = this.ctx.exports.UserDurableObject.get(userId);
    const preflight = await user.inspectManagerKnowledge(managerId);
    if (!preflight.ok) {
      throw new Error(`Manager Knowledge preflight failed: ${preflight.code}.`);
    }
    if (preflight.value.managerId !== managerId) {
      throw new Error("Manager Knowledge preflight failed: permission_denied.");
    }
    if (preflight.value.accountState === "bound") return;
    if (preflight.value.accountState === "legacy" ||
        preflight.value.accountState === "incompatible") {
      throw new Error("Manager Knowledge preflight failed: dependency_unavailable.");
    }

    const contract = await capability.assertBoundTo(managerId);
    if (contract !== "cybernest-knowledge-read-v1") {
      throw new Error("Manager Knowledge integrity_failure: incompatible reader contract.");
    }
    await user.ensureKnowledgeAccount(capability);
  }

  async ensureManagerKnowledgeBronzeRoles(
    managerId: string,
    writer: Fetcher<ManagerKnowledgeBronzeWriter>,
  ): Promise<void> {
    if (!CYBERNEST_MANAGER_UUID.test(managerId))
      throw new TypeError("Manager ID must be a UUID.");

    const contract = await writer.assertBoundTo(managerId);
    if (contract !== "cybernest-knowledge-bronze-write-v2")
      throw new Error("Manager Knowledge integrity_failure: incompatible Bronze writer contract.");

    const userId = this.ctx.exports.UserDurableObject.idFromName(managerId);
    const user = this.ctx.exports.UserDurableObject.get(userId);
    const preflight = await user.inspectManagerKnowledge(managerId);
    if (!preflight.ok)
      throw new Error(`Manager Knowledge preflight failed: ${preflight.code}.`);
    if (preflight.value.managerId !== managerId)
      throw new Error("Manager Knowledge preflight failed: permission_denied.");
    if (preflight.value.accountState !== "bound")
      throw new Error("Manager Knowledge preflight failed: dependency_unavailable.");
    if (preflight.value.bronzeRoles.writer === "incompatible" ||
        preflight.value.bronzeRoles.sourceReader === "incompatible")
      throw new Error("Manager Knowledge integrity_failure: incompatible Bronze role slot.");

    await user.ensureManagerKnowledgeBronzeRoles(writer);
  }

}

/** Owner-bound metadata reader kept in a separate native capability slot from the writer. */
@validateRpc()
export class ManagerKnowledgeSourceReader
  extends WorkerEntrypoint<Env, ManagerKnowledgeSourceReaderProps> {
  async assertBoundTo(managerId: string): Promise<"cybernest-knowledge-source-read-v1"> {
    const props = this.ctx.props;
    if (!CYBERNEST_MANAGER_UUID.test(props.managerId) || props.managerId !== managerId)
      throw new TypeError("Knowledge source reader is bound to another Manager.");
    return "cybernest-knowledge-source-read-v1";
  }

  async acknowledgeWorkNote(workspace:string,chat:number,operation:string,receipt:import("@gadgets/workshop-shared/api").WorkNoteSettlement):Promise<void> {
    const {managerId}=this.ctx.props;
    if (!CYBERNEST_MANAGER_UUID.test(managerId)) throw new TypeError("Knowledge source reader requires a Manager binding.");
    const ns=this.ctx.exports.UserDurableObject;
    await ns.get(ns.idFromName(managerId)).acknowledgeManagerWorkNote(managerId,workspace,chat,operation,receipt);
  }

  async freezeWorkNote(workspaceId:string, chat:number, proposal:unknown):Promise<unknown> {
    const {managerId}=this.ctx.props;
    if (!CYBERNEST_MANAGER_UUID.test(managerId)) throw new TypeError("Knowledge source reader requires a Manager binding.");
    const ns=this.ctx.exports.UserDurableObject;
    return ns.get(ns.idFromName(managerId)).freezeManagerWorkNote(managerId,workspaceId,chat,proposal);
  }

}

// Re-export entrypoint types from overseer.ts.
export { OverseerDurableObject, GatekeeperLoopback, GatekeeperHookLoopback,
    CodeModeTailLoopback, AgentSpawnerGatekeeper, GadgetTailLoopback,
    AgentSelfLoopback };

// Re-export the loopback that applies the workspace's fetch policy.
export { FetchLoopback };

// Declare optional environment variables here since they may be omitted from wrangler.jsonc.
type Env = Cloudflare.Env & {
  // Set these if using Cloudflare Access for authentication, otherwise username/password is used.
  CF_ACCESS_AUD?: string,  // audience
  CF_ACCESS_ISS?: string,  // team URL, i.e. https://<team>.cloudflareaccess.com
  DEV?: boolean;
  FLAGS?: Flagship;
  // Bound only where the backend serves the Workshop's pages itself rather than behind the router.
  ASSETS?: Fetcher;
  // Cybernest uses the Workshop only as a private Manager-scoped Worker. The starter wrapper sets
  // this flag and leaves no public route or workers.dev route pointing at the Workshop.
  CYBERNEST_PRIVATE_MANAGER_RUNTIME?: string;
}

const CYBERNEST_MANAGER_UUID =
    /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|f{8}-f{4}-f{4}-f{4}-f{12})$/u;

function isCybernestPrivateRuntime(env: Env): boolean {
  return env.CYBERNEST_PRIVATE_MANAGER_RUNTIME === "true";
}

const CYBERNEST_OS_CONNECTION_LIFETIME_MS = 3_600_000;
const CYBERNEST_OS_CONNECTION_PROOF_LIFETIME_SECONDS = 60;
const CYBERNEST_OS_CONNECTION_PROOF_CLAIMS = new Set([
  "iss", "aud", "sub", "purpose", "environment", "deployment", "iat", "exp",
]);

type CybernestConnectionProofConfig = {
  publicJwk: JWK;
  issuer: string;
  audience: string;
  environment: string;
  deployment: string;
  allowedOrigins: Set<string>;
};

function cybernestConnectionProofConfig(env: Env): CybernestConnectionProofConfig | null {
  const publicJwkText = env.CYBERNEST_OS_PROOF_PUBLIC_JWK;
  const issuer = env.CYBERNEST_OS_PROOF_ISSUER;
  const audience = env.CYBERNEST_OS_PROOF_AUDIENCE;
  const environment = env.CYBERNEST_OS_PROOF_ENVIRONMENT;
  const deployment = env.CYBERNEST_OS_PROOF_DEPLOYMENT;
  const allowedOriginsText = env.CYBERNEST_OS_ALLOWED_ORIGINS;
  if (!publicJwkText || !issuer || !audience || !environment || !deployment ||
      !allowedOriginsText || [issuer, audience, environment, deployment].some(value =>
        value.trim() !== value)) {
    return null;
  }

  try {
    const parsedJwk: unknown = JSON.parse(publicJwkText);
    if (parsedJwk === null || typeof parsedJwk !== "object" || Array.isArray(parsedJwk)) {
      return null;
    }
    const jwk = parsedJwk as Record<string, unknown>;
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" ||
        typeof jwk.y !== "string" ||
        ["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some(name => name in jwk)) {
      return null;
    }

    const parsedOrigins: unknown = JSON.parse(allowedOriginsText);
    if (!Array.isArray(parsedOrigins) || parsedOrigins.length === 0 ||
        !parsedOrigins.every((origin): origin is string => typeof origin === "string" &&
          origin.length > 0 && origin.trim() === origin)) {
      return null;
    }
    const allowedOrigins = new Set<string>();
    for (const origin of parsedOrigins) {
      if (new URL(origin).origin !== origin) return null;
      allowedOrigins.add(origin);
    }
    if (allowedOrigins.size !== parsedOrigins.length) return null;

    return {
      publicJwk: {kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y},
      issuer,
      audience,
      environment,
      deployment,
      allowedOrigins,
    };
  } catch {
    return null;
  }
}

async function cybernestManagerIdFromConnectionProof(
    proof: string, config: CybernestConnectionProofConfig): Promise<string | null> {
  try {
    const key = await importJWK(config.publicJwk, "ES256");
    const {payload, protectedHeader} = await jwtVerify(proof, key, {
      algorithms: ["ES256"],
      issuer: config.issuer,
      audience: config.audience,
    });
    const claims = Object.keys(payload);
    if (claims.length !== CYBERNEST_OS_CONNECTION_PROOF_CLAIMS.size ||
        claims.some(claim => !CYBERNEST_OS_CONNECTION_PROOF_CLAIMS.has(claim)) ||
        Object.keys(protectedHeader).length !== 2 || protectedHeader.alg !== "ES256" ||
        protectedHeader.typ !== "cybernest-os-connection+jwt") {
      return null;
    }

    const {iss, aud, sub, purpose, environment, deployment, iat, exp} = payload;
    const now = Math.floor(Date.now() / 1_000);
    if (iss !== config.issuer || aud !== config.audience ||
        typeof sub !== "string" || !CYBERNEST_MANAGER_UUID.test(sub) ||
        purpose !== "os_connection" ||
        environment !== config.environment || deployment !== config.deployment ||
        typeof iat !== "number" || !Number.isSafeInteger(iat) ||
        typeof exp !== "number" || !Number.isSafeInteger(exp) ||
        iat > now || exp <= now || exp <= iat ||
        exp - iat > CYBERNEST_OS_CONNECTION_PROOF_LIFETIME_SECONDS) {
      return null;
    }
    return sub;
  } catch {
    return null;
  }
}

// The User-Agent `cf-os api` (packages/api-cli) sends: `cf-os-api/<version>`.
const CF_OS_CLI_USER_AGENT = /^cf-os-api\//;

const CLI_ADMINS_ONLY =
    "On this deployment the cf-os CLI is limited to deployment admins (anything goes on a local dev server).";

// =======================================================================================

@validateRpc()
class AuthenticatedApiImpl extends RpcTarget implements AuthenticatedApi {
  constructor(private ctx: ExecutionContext, private env: Env,
      userId: DurableObjectId,
      private abortSession: (reason: Error) => void,
      private via: AdminVia,
      private accessSession?: { jwt: string; expiresAt: number }) {
    super();

    this.#userId = userId;
    this.overseers = this.ctx.exports.OverseerDurableObject;
    this.users = this.ctx.exports.UserDurableObject;
  }

  private overseers: DurableObjectNamespace<OverseerDurableObject>;
  private users: DurableObjectNamespace<UserDurableObject>;

  #userId: DurableObjectId;
  #userSearchPolicyCache?: { expiresAt: number; promise: Promise<boolean> };

  #userSearchEnabled(): Promise<boolean> {
    let cached = this.#userSearchPolicyCache;
    if (cached && Date.now() < cached.expiresAt) return cached.promise;

    let promise = readAdminConfig(this.env).then(config => config.userSearchEnabled);
    let next = { expiresAt: Date.now() + USER_SEARCH_POLICY_CACHE_TTL_MS, promise };
    this.#userSearchPolicyCache = next;
    promise.catch(() => {
      if (this.#userSearchPolicyCache === next) this.#userSearchPolicyCache = undefined;
    });
    return promise;
  }

  // Get a stub pointing at the user DO. We create a new stub for every request so that we don't
  // have to worry about detecting when a stub has become broken.
  get #user(): DurableObjectStub<UserDurableObject> {
    return wrapDoStubForTelemetry(this.users.get(this.#userId));
  }

  #isAdmin(): boolean {
    let name = this.#userId.name;
    return !!name && isDeploymentAdmin(this.env, name);
  }

  #checkWorkNoteSession(): void {
    if (this.accessSession?.expiresAt !== undefined && this.accessSession.expiresAt <= Date.now()) {
      throw new Error("Access session expired.");
    }
  }

  readWorkNoteResults(cursor: import("@gadgets/workshop-shared/api").WorkNoteResultCursor | null):
      Promise<import("@gadgets/workshop-shared/api").WorkNoteResultPage> {
    this.#checkWorkNoteSession();
    return retryOnDoReset(() => this.#user.readWorkNoteResults(cursor));
  }

  resumeWorkNoteDelivery(notice: import("@gadgets/workshop-shared/api").WorkNoteNotice): Promise<void> {
    this.#checkWorkNoteSession();
    return this.#user.resumeWorkNoteDelivery(notice);
  }

  dismissWorkNoteResult(notice: import("@gadgets/workshop-shared/api").WorkNoteNotice): Promise<void> {
    this.#checkWorkNoteSession();
    return this.#user.dismissWorkNoteResult(notice);
  }

  workNoteWithdrawal(input:import("@gadgets/workshop-shared/api").WorkNoteWithdrawalIntent,confirm:boolean) {
    this.#checkWorkNoteSession();
    return this.#user.workNoteWithdrawal(input,confirm);
  }

  readOwnWorkNote(note:string,version:string):Promise<{note:string;version:string;markdown:string;generation:number;experiences?:{ref:string;start:number}[]}|null> {
    this.#checkWorkNoteSession();
    return retryOnDoReset(()=>this.#user.readOwnWorkNote(note,version));
  }

  whoami(): Promise<AiChatAuthorInfo> {
    // Pure-read delegations retry once across a user-DO reset (see retryOnDoReset); writes never do.
    return retryOnDoReset(() => this.#user.whoami());
  }
  async beginDeviceSessionHandoff(publicKey: string, state: string) {
    if (this.accessSession?.expiresAt !== undefined &&
        this.accessSession.expiresAt <= Date.now()) {
      throw new Error("The Access session has expired. Sign in again before connecting the app.");
    }
    const result = await this.#user.stageDeviceSessionHandoff(
        publicKey, state, this.accessSession?.jwt);
    return result;
  }
  setOwnDisplayName(name: string): Promise<void> {
    return this.#user.setOwnDisplayName(name);
  }
  setOwnCommitEmail(email: string | null): Promise<void> {
    return this.#user.setOwnCommitEmail(email);
  }
  async searchUsers(query: string, excludeIds: string[]): Promise<UserDirectoryRecord[]> {
    if (!(await this.#userSearchEnabled())) return [];
    return retryOnDoReset(() => this.ctx.exports.UserDirectoryDurableObject.getByName("")
        .searchUsers(query, [this.#userId.name!, ...excludeIds]));
  }
  changePassword(oldHash: Uint8Array, newHash: Uint8Array): Promise<void> {
    return this.#user.changePassword(oldHash, newHash);
  }
  hasPasswordLogin(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.hasPasswordLogin());
  }
  listModels(kind?: ModelKind): Promise<AiChatAuthorInfo[]> {
    return retryOnDoReset(() => this.#user.listModels(kind));
  }
  addModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig,
           copySecretsFrom?: string): Promise<void> {
    return this.#user.addModel(profile, config, copySecretsFrom);
  }
  getModelConfig(id: string): Promise<{profile: AiChatAuthorInfo, config: RedactedAiModelConfig}> {
    return retryOnDoReset(() => this.#user.getModelConfig(id));
  }
  updateModel(profile: AiChatAuthorInfo, config: RedactedAiModelConfig): Promise<void> {
    return this.#user.updateModel(profile, config);
  }
  deleteModel(id: string): Promise<void> {
    return this.#user.deleteModel(id);
  }
  setQuickModel(id: string | null): Promise<void> {
    return this.#user.setQuickModel(id);
  }
  getQuickModel(): Promise<null | string> {
    return retryOnDoReset(() => this.#user.getQuickModel());
  }

  registerNotificationDevice(registration: string | WebPushSubscription): Promise<void> {
    return this.#user.registerNotificationDevice(registration);
  }

  registerAuthorizedNotificationDevice(deviceRegistrationId: string): Promise<void> {
    return this.#user.registerAuthorizedNotificationDevice(deviceRegistrationId);
  }

  authorizeNotificationDevice(): Promise<string> {
    return this.#user.authorizeNotificationDevice();
  }

  subscribeToNotifications(
      subscriber: RpcStub<NotificationSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToNotifications(subscriber);
  }

  setWorkspaceNotificationMute(workspaceId: string, mute: NotificationMute | null): Promise<void> {
    return this.#user.setWorkspaceNotificationMute(workspaceId, mute);
  }

  getUnreadThreads() {
    return retryOnDoReset(() => this.#user.getUnreadThreads());
  }

  getWorkspaceUnreadState(workspaceId: string) {
    return retryOnDoReset(() => this.#user.getWorkspaceUnreadState(workspaceId));
  }

  getUnreadSummary() {
    return retryOnDoReset(() => this.#user.getUnreadSummary());
  }

  updatePreferences(update: UserPreferencesUpdate): Promise<void> {
    return retryOnDoReset(() => this.#user.updatePreferences(update));
  }

  subscribeToPreferences(subscriber: RpcStub<UserPreferencesSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToPreferences(subscriber);
  }

  subscribeToUnreadState(scope: UnreadStateScope,
      subscriber: RpcStub<UnreadStateSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToUnreadState(scope, subscriber);
  }

  markWorkspaceRead(workspaceId: string): Promise<void> {
    return retryOnDoReset(() => this.#user.markWorkspaceRead(workspaceId));
  }

  markAllRead(): Promise<void> {
    return retryOnDoReset(() => this.#user.markAllRead());
  }

  getPreferredModel(): Promise<string | null> {
    return retryOnDoReset(() => this.#user.getPreferredModel());
  }
  setPreferredModel(id: string | null): Promise<void> {
    return this.#user.setPreferredModel(id);
  }
  isOnboardingCompleted(): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isOnboardingCompleted());
  }
  completeOnboarding(): Promise<void> {
    return this.#user.completeOnboarding();
  }

  getCloudflareUsage(): Promise<CloudflareUsageInfo> {
    return getUsageInfo(this.env, this.#user);
  }

  listCloudflareAccounts(): Promise<CloudflareAccountOption[]> {
    return listConnectedAccounts(this.env, this.#user);
  }

  selectCloudflareAccount(accountId: string): Promise<void> {
    return selectAccount(this.env, this.#user, accountId);
  }

  async setAvatar(data: Uint8Array | null): Promise<void> {
    if (data) {
      if (data.byteLength > 100 * 1024) {
        throw new Error("Avatar too large (max 100 KB)");
      }
      // Verify the data starts with a known image magic-byte header.
      let isJpeg = data[0] === 0xFF && data[1] === 0xD8 && data[2] === 0xFF;
      let isPng = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4E && data[3] === 0x47;
      if (!isJpeg && !isPng) {
        throw new Error("Avatar must be a JPEG or PNG image");
      }
    }
    // Avatar data lives in KV (global), not the user's DO storage, so we
    // read/write it directly here to avoid routing through the DO location.
    let userId = this.#userId.name!;
    if (data) {
      await this.env.AVATARS.put(userId, data);
    } else {
      await this.env.AVATARS.delete(userId);
    }
  }
  async getAvatar(userId: string): Promise<Uint8Array | null> {
    let result = await this.env.AVATARS.get(userId, "arrayBuffer");
    if (!result) return null;
    return new Uint8Array(result);
  }

  async getAiConfig(): Promise<AiGatewayInfo> {
    let models = await getGatewayModels(this.env);
    if (models) {
      return {
        enabled: true,
        enabledProviders: models.addableProviders,
        builtInModelIds: models.all.map(model => model.id),
        userModelsEnabled: models.userModels,
      };
    } else {
      return { enabled: false };
    }
  }

  getUiFeatureFlags(): Promise<UiFeatureFlags> {
    return resolveUiFeatureFlags(this.env, this.#userId.name!);
  }

  async #openWorkspaceInternal(id: string, shareKey?: string,
                            configureObservers?: RpcStub<ObserverConfigCallback>)
      : Promise<NativeRpcStub<Overseer>> {
    let userId = this.#userId.toString();
    let profileId = this.#userId.name!;
    let overseerId;
    try {
      overseerId = this.overseers.idFromString(id);
    } catch {
      throw createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    }
    let overseer = this.overseers.get(overseerId);

    // HACK: Detect loss of the connection to the DO by:
    // - Pass a callback to overseer.open() which it should call when the session is disposed.
    // - Detect if the callback itself is disposed before being called, suggesting the connection
    //   was lost.
    // If the connection is lost, we abort this I/O context, which kills the WebSocket from the
    // client, forcing it to engage its reconnect logic, which should recover.
    // TODO: Implement onRpcBroken() in the built-in RPC system, matching Cap'n Web, and use that
    //   instead.
    // TODO: Consider how to reconnect to one DO without resetting the whole WebSocket. Probably
    //   needs new code on the client side. However, typically a client only ever opens one
    //   gadget at a time (since each tab is a separate client), so it's probably fine for now.
    let closed = false;
    let started = false;
    let notifyClosed = () => {
      closed = true;
    };
    (notifyClosed as any)[Symbol.dispose] = () => {
      if (started && !closed) {
        // this.ctx.abort() would be nicer here, but it is still marked experimental in the
        // workers runtime.
        this.abortSession(new Error(`lost connection to workspace DO (gadget ${id})`));
      }
    }

    let result;
    try {
      result = await overseer.open(userId, profileId, notifyClosed, shareKey, configureObservers);
    } catch (err) {
      // A denial proves this user's listing for the workspace is stale: revocation tries to drop it
      // (refreshAffectedCollaboratorListings), but that push is best-effort. Only catches entries
      // they click; others stay frozen at revocation, as a disconnected collaborator gets no pushes.
      if (getOpenWorkspaceErrorCode(err) === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied) {
        await this.#user.forgetSharedWorkspace(id);
      }
      throw err;
    }
    started = true;
    return result;
  }

  async openWorkspace(id: string, shareKey?: string,
                      configureObservers?: RpcStub<ObserverConfigCallback>)
      : Promise<RpcStub<Overseer>> {
    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return this.#openWorkspaceInternal(id, shareKey, configureObservers);
  }

  async newWorkspace(): Promise<RpcStub<Overseer>> {
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newWorkspace(id, "Untitled Workspace");
    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      source: "blank",
    });
    let result = await this.openWorkspace(id);
    if (!result) {
      throw new Error("Open failed despite newly-created workspace?");
    }
    return result;
  }

  inspectDefaultWorkspace(): Promise<import("@gadgets/workshop-shared/api").DefaultWorkspaceState> {
    return retryOnDoReset<import("@gadgets/workshop-shared/api").DefaultWorkspaceState>(() => this.#user.inspectDefaultWorkspace());
  }

  defaultWorkspace(mode: "prepare" | "observe"): Promise<string | null> {
    return mode === "observe"
      ? retryOnDoReset(() => this.#user.defaultWorkspace(mode))
      : this.#user.defaultWorkspace(mode);
  }

  async listWorkspaces(): Promise<WorkspaceMetadataWithTimestamps[]> {
    return retryOnDoReset(() => this.#user.listWorkspaces());
  }

  async setWorkspacePinned(workspaceId: string, pinned: boolean): Promise<void> {
    return retryOnDoReset(() => this.#user.updatePinned(workspaceId, pinned));
  }

  subscribeToWorkspaces(subscriber: RpcStub<WorkspacesSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaces(subscriber);
  }

  listOutputs(): Promise<ListOutputsResult> {
    return this.#user.listOutputs();
  }

  subscribeToOutputs(subscriber: RpcStub<OutputsSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToOutputs(subscriber);
  }

  subscribeToWorkspaceSummaries(subscriber: RpcStub<WorkspaceSummarySubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaceSummaries(subscriber);
  }

  subscribeToWorkspaceHooks(subscriber: RpcStub<WorkspaceHooksSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToWorkspaceHooks(subscriber);
  }

  async listOutputFormats(): Promise<OutputFormatOffer[]> {
    let offers = await listFormatOffers(this.env, await readAdminConfig(this.env));
    // Neither the agent's hint nor the binding details are part of what a user is offered here.
    return offers.map(({agentHint: _agentHint, bindings: _bindings, ...offer}) => offer);
  }

  listGatekeeperVendors(filter?: GatekeeperVendorFilter): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listGatekeeperVendors(filter));
  }

  connectAccount(vendorId: string, resourceTypeIds?: string[]): Promise<ConnectFlowStart> {
    return this.#user.connectAccount(vendorId, resourceTypeIds);
  }

  completeConnectHandoff(ticket: string, nonce: string): Promise<void> {
    return this.#user.completeConnectHandoff(ticket, nonce);
  }

  ensureAccountResources(accountId: number, resourceTypeIds: string[])
      : Promise<ConnectFlowStart | null> {
    return this.#user.ensureAccountResources(accountId, resourceTypeIds);
  }

  listAddableGatekeepers(): Promise<GatekeeperVendorInfo[]> {
    return retryOnDoReset(() => this.#user.listAddableGatekeepers());
  }

  provisionAmbientAccount(vendorId: string): Promise<void> {
    return this.#user.provisionAmbientAccount(vendorId);
  }

  subscribeConnectedAccounts(
      subscriber: RpcStub<ConnectedAccountsSubscriber>, filter?: ConnectedAccountsFilter)
      : Promise<RpcStub<{}>> {
    return this.#user.subscribeConnectedAccounts(subscriber, filter);
  }

  disconnectAccount(accountId: number): Promise<void> {
    return this.#user.disconnectAccount(accountId);
  }

  reconnectAccount(accountId: number): Promise<ConnectFlowStart> {
    return this.#user.reconnectAccount(accountId);
  }

  startResourceConfigurator(
      accountId: number,
      resourceTypeId: string) {
    return this.#user.startResourceConfigurator(accountId, resourceTypeId);
  }

  startCreationConfigurator(accountId: number, resourceTypeId: string, purpose?: "create" | "save") {
    return this.#user.startCreationConfigurator(accountId, resourceTypeId, purpose);
  }

  saveFile(accountId: number, resourceTypeId: string, destination: string, name: string,
      contentType: string, file: ReadableStream<Uint8Array>) {
    return this.#user.saveFile(accountId, resourceTypeId, destination, name, contentType, file);
  }

  async dismissSharedWorkspace(workspaceId: string): Promise<void> {
    return this.#user.forgetSharedWorkspace(workspaceId);
  }

  async listOwnBlueprints(): Promise<BlueprintUserSummary[]> {
    return retryOnDoReset(() => this.#user.listBlueprints());
  }

  async getOwnBlueprint(blueprintId: string): Promise<BlueprintUserSummary | null> {
    return retryOnDoReset(() => this.#user.getBlueprint(blueprintId));
  }

  subscribeToOwnBlueprints(subscriber: RpcStub<OwnBlueprintsSubscriber>): Promise<RpcStub<{}>> {
    return this.#user.subscribeToOwnBlueprints(subscriber);
  }

  async listLibraryBlueprints(): Promise<BlueprintLibrarySummary[]> {
    return retryOnDoReset(() => this.#user.listLibraryBlueprints());
  }

  async setBlueprintPinned(blueprintId: string, pinned: boolean): Promise<void> {
    return this.#user.setBlueprintPinned(blueprintId, pinned);
  }

  async isBlueprintPinned(blueprintId: string): Promise<boolean> {
    return retryOnDoReset(() => this.#user.isBlueprintPinned(blueprintId));
  }

  async listFeaturedBlueprints(): Promise<BlueprintPublicInfo[]> {
    return (await listFeaturedBlueprintsFromKv(this.env)).map(
        blueprint => publicBlueprintInfo(blueprint.id, blueprint.metadata));
  }

  async addBlueprintToLibrary(blueprintId: string): Promise<void> {
    return this.#user.addBlueprintToLibrary(blueprintId);
  }

  async removeBlueprintFromLibrary(blueprintId: string): Promise<void> {
    return this.#user.removeBlueprintFromLibrary(blueprintId);
  }

  isBlueprintInLibrary(blueprintId: string): Promise<{ uploaded: boolean } | null> {
    return retryOnDoReset(() => this.#user.isBlueprintInLibrary(blueprintId));
  }

  async importBlueprint(archive: ReadableStream<Uint8Array>): Promise<string> {
    let { metadata, contentLength, content } = await parseBlueprintArchive(archive);
    delete metadata.screenshot;
    let blueprintId = randomBlueprintId();
    let r2Key = blueprintContentKey(blueprintId, metadata);

    try {
      let fixedLengthStream = new FixedLengthStream(contentLength);

      await Promise.all([
        content.pipeTo(fixedLengthStream.writable),
        this.env.BLUEPRINT_CONTENT.put(r2Key, fixedLengthStream.readable),
      ]);

      let kvRecord: BlueprintKvRecord = {
        metadata,
        ownerId: this.#userId.toString(),
      };

      await this.env.BLUEPRINTS.put(blueprintId, JSON.stringify(kvRecord));

      await this.#user.importBlueprint(blueprintId, metadata);

      recordAnalytics(this.ctx, this.env, {
        event_name: "blueprint_imported",
        user_id: this.#userId.toString(),
        blueprint_id: blueprintId,
      });

      return blueprintId;
    } catch (err) {
      // Try to delete what we uploaded, but don't wait for results becasue there's nothing we
      // can do if they fail, and we already have an error to throw.
      this.env.BLUEPRINTS.delete(blueprintId);
      this.env.BLUEPRINT_CONTENT.delete(r2Key);
      throw err;
    }
  }

  async newWorkspaceFromBlueprint(
    blueprintId: string,
    bindings: Record<string, BlueprintBindingAssignment>
  ): Promise<RpcStub<Overseer>> {
    // 1. Read blueprint from KV.
    let kvRecord = await readBlueprintKvRecord(this.env, blueprintId);
    if (!kvRecord) throw new Error("Blueprint not found.");

    // 2. Create new Overseer DO (same as newWorkspace()).
    let id = this.overseers.newUniqueId().toString();
    await this.#user.newProvisionalWorkspace(id, kvRecord.metadata.title);
    let overseerResult = await this.#openWorkspaceInternal(id);

    // 3. Initialize from the blueprint's code. The Overseer reads it for itself, as the version
    //    this metadata describes, so that it is the code the bindings assigned below belong to.
    let overseerDo = this.overseers.get(this.overseers.idFromString(id));
    await overseerDo.initializeFromBlueprint(blueprintId, kvRecord.metadata,
        deploymentOutputForBlueprint(await readAdminConfig(this.env), blueprintId,
            sanitizeBlueprintOutput(kvRecord.metadata.output)));

    // 4. Create gatekeepers from assignments and bind them into the workspace's (only) gadget.
    let metadata = await overseerResult.getMetadata();
    using gadget = await overseerResult.getGadget(metadata.defaultGadgetId!);

    // Defensively put blueprint bindings into a map (not a raw object) until we've had a chance to
    // validate the names.
    let blueprintBindings = new Map(Object.entries(kvRecord.metadata.bindings));
    let gadgetId = metadata.defaultGadgetId!;

    // Create gatekeepers in two phases: first every non-spawner binding (binding the
    // non-spawnerOnly ones into the gadget, and recording each created gatekeeper's id by
    // binding name), then the agent spawners, whose configs reference the phase-one results
    // symbolically (see SpawnerEnvTarget).
    let createdIds = new Map<string, WorkpieceId>();
    let gkPromises: Promise<void>[] = [];

    for (let [bindingName, assignment] of Object.entries(bindings)) {
      let blueprintBinding = blueprintBindings.get(bindingName);
      if (!blueprintBinding) {
        throw new Error(`Unknown binding name: ${bindingName}`);
      }

      gkPromises.push((async () => {
        let gk;
        if (assignment.type === "gatekeeper") {
          gk = await overseerResult.newGatekeeper(assignment.accountId, assignment.resourceUrl);
          if (!gk) {
            throw new Error(`Failed to create gatekeeper for binding "${bindingName}".`);
          }
        } else if (assignment.type === "aiModel") {
          gk = await overseerResult.newAiModelGatekeeper(assignment.modelId);
        } else {
          return;  // agent spawners are created in phase two
        }
        try {
          const bindingId = await gk.getId();
          createdIds.set(bindingName, bindingId);
          // A spawnerOnly binding exists purely to feed some spawner's env; it is not bound
          // into the gadget itself.
          if (!blueprintBinding.spawnerOnly) {
            await gadget.bind(bindingName, bindingId);
          }
        } finally {
          gk[Symbol.dispose]();
        }
      })());
    }

    await Promise.all(gkPromises);

    // Phase two: agent spawners, with the full AgentSpawnerConfig reconstructed -- displayName
    // from the binding's title, modelId from the assignment, and env resolved against the
    // phase-one gatekeepers and the new gadget.
    for (let [bindingName, assignment] of Object.entries(bindings)) {
      if (assignment.type !== "agentSpawner") continue;
      let blueprintBinding = blueprintBindings.get(bindingName);
      if (blueprintBinding?.type !== "agentSpawner") {
        throw new Error(`Binding "${bindingName}" type mismatch.`);
      }

      let env: Record<string, WorkpieceId> = {};
      for (let [envName, target] of Object.entries(blueprintBinding.env)) {
        if (target.type === "gadget") {
          env[envName] = gadgetId;
        } else {
          const bindingId = createdIds.get(target.name);
          if (bindingId === undefined) {
            throw new Error(`Agent spawner binding "${bindingName}" references binding ` +
                `"${target.name}", which was not assigned.`);
          }
          env[envName] = bindingId;
        }
      }

      let config: AgentSpawnerConfig = {
        displayName: blueprintBinding.title,
        modelId: assignment.modelId,
        env,
      };
      using gk = await overseerResult.newAgentSpawnerGatekeeper(config);
      await gadget.bind(bindingName, await gk.getId());
    }

    recordAnalytics(this.ctx, this.env, {
      event_name: "gadget_created",
      user_id: this.#userId.toString(),
      gadget_id: id,
      blueprint_id: blueprintId,
      source: "blueprint",
    });

    // @ts-expect-error Cap'n Web RPC stubs and native RPC stubs are compatible but the type
    //     system doesn't know this.
    return overseerResult;
  }

  async deleteOrphanedBlueprint(blueprintId: string): Promise<void> {
    return this.#user.deleteOwnedBlueprint(blueprintId);
  }

  // --- Gatekeeper management apps ---

  // The management apps available to the current user: their connected accounts that declare a
  // top-level UI (AccountDescription.providesUi). The app id is the gatekeeper's routing id (its
  // vendor id, e.g. "context"), so each app is hosted at /gatekeepers/<vendorId>. UI-providing
  // accounts are auto-provisioned singletons (one per vendor), so the vendor id identifies them.
  async listGatekeeperApps(): Promise<GatekeeperAppInfo[]> {
    // listProvidedAccounts provisions auto-provisioned accounts first (idempotent), so their apps
    // appear in the nav even before the user opens a gadget — in a single round trip.
    let accounts = await this.#user.listProvidedAccounts(true);
    return accounts
        .filter((account: (typeof accounts)[number]) => account.description.providesUi)
        .map((account: (typeof accounts)[number]) => ({
          id: account.vendorId,
          title: account.description.providesUi!.title,
          icon: account.description.providesUi!.icon,
        }));
  }

  async getGatekeeperApp(vendorId: string): Promise<GatekeeperUiFrame | null> {
    // Self-sufficient: listProvidedAccounts provisions auto-provisioned accounts first (idempotent),
    // so a direct URL load of /gatekeepers/$id works without racing the Header's listGatekeeperApps.
    let user = this.#user;  // one stub for both calls
    let accounts = await user.listProvidedAccounts(true, vendorId);
    let app = accounts.find(account => account.vendorId === vendorId && account.description.providesUi);
    if (!app) return null;
    // isAdmin is supplied fresh per open so admin-gated features reflect the user's current status.
    return user.startAccountAppUi(app.accountId, { isAdmin: this.#isAdmin() });
  }

  async createGatekeeperUserSelection(
      vendorId: string, selectedUserId: string,
  ): Promise<GatekeeperUserSelection | null> {
    let selector = this.#user;
    let accounts = await selector.listProvidedAccounts();
    let app = accounts.find(account => account.vendorId === vendorId && account.description.providesUi);
    if (!app) throw new Error("No such app.");
    return selector.createGatekeeperUserSelection(app.accountId, selectedUserId);
  }

  // --- Deployment admin ---

  async amIAdmin(): Promise<boolean> {
    return this.#isAdmin();
  }

  async getAdminApi(): Promise<RpcStub<AdminApi> | null> {
    if (!this.#isAdmin()) return null;
    // #isAdmin() guarantees a non-empty user id name. Forwarded to gatekeepers when listing the
    // resource catalog so RBAC-gated ones still surface for this admin.
    let adminUserId = this.#userId.name!;
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return new AdminApiImpl(this.ctx, this.env, adminUserId, this.via);
  }
}

async function serveBlueprintScreenshot(env: Env, blueprintId: string): Promise<Response> {
  let object = await env.BLUEPRINT_CONTENT.get(`${BLUEPRINT_SCREENSHOT_R2_PREFIX}${blueprintId}`);
  if (!object) return new Response("Not Found", {status: 404});

  let contentType = object.httpMetadata?.contentType;
  if (contentType !== "image/jpeg" && contentType !== "image/png") {
    contentType = "image/jpeg";
  }

  return new Response(object.body, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

@validateRpc()
class CybernestConnectionBootstrapImpl extends RpcTarget implements CybernestConnectionBootstrapApi {
  constructor(
      private ctx: ExecutionContext,
      private env: Env,
      private proofConfig: CybernestConnectionProofConfig,
      private closeConnection: () => void) {
    super();
    this.#publicApi = new PublicApiImpl(ctx, env, () => {}, undefined, false, "api");
  }

  #publicApi: PublicApiImpl;
  #proofAttempted = false;

  getBlueprint(id: string): Promise<BlueprintPublicInfo | null> {
    return this.#publicApi.getBlueprint(id);
  }

  downloadBlueprint(id: string): Promise<ReadableStream<Uint8Array>> {
    return this.#publicApi.downloadBlueprint(id);
  }

  async presentProof(proof: string): Promise<CybernestConnectionProofResult> {
    if (this.#proofAttempted) {
      throw new Error("This connection has already received a proof.");
    }
    this.#proofAttempted = true;

    const managerId = await cybernestManagerIdFromConnectionProof(proof, this.proofConfig);
    if (managerId === null) {
      this.closeConnection();
      throw new Error("Invalid Cybernest OS connection proof.");
    }

    try {
      const userId = this.ctx.exports.UserDurableObject.idFromName(managerId);
      await this.ctx.exports.UserDurableObject.get(userId)
          .ensureCybernestManager(managerId, true);
      const authenticatedApi = new AuthenticatedApiImpl(this.ctx, this.env, userId, () => {
        this.closeConnection();
      }, "api");
      const serverConfig = await getServerConfig(this.env);
      return { authenticatedApi, serverConfig };
    } catch (error) {
      logger.warn("failed to establish Cybernest Manager session", {
        event: "manager.connection.failed",
        error,
      });
      this.closeConnection();
      throw error;
    }
  }
}

function newCybernestBootstrapWebSocketResponse(
    ctx: ExecutionContext,
    env: Env,
    proofConfig: CybernestConnectionProofConfig): Response {
  const pair = new WebSocketPair();
  const server = pair[0];
  server.accept();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposeSession: (() => void) | undefined;
  let finished = false;
  const cleanup = (): void => {
    if (finished) return;
    finished = true;
    if (timer !== undefined) clearTimeout(timer);
    server.removeEventListener("close", cleanup);
    disposeSession?.();
  };
  const closeConnection = (): void => {
    try {
      cleanup();
    } finally {
      if (server.readyState === WebSocket.OPEN) {
        server.close(1000, "Cybernest connection lifetime ended");
      }
    }
  };
  const expireConnection = (): void => {
    try {
      if (server.readyState === WebSocket.OPEN) {
        server.close(1000, "Cybernest connection lifetime ended");
      }
    } finally {
      cleanup();
    }
  };
  server.addEventListener("close", cleanup, {once: true});
  timer = setTimeout(expireConnection, CYBERNEST_OS_CONNECTION_LIFETIME_MS);

  try {
    const bootstrap = new CybernestConnectionBootstrapImpl(ctx, env, proofConfig, closeConnection);
    const session = newWebSocketRpcSession(server, bootstrap);
    disposeSession = () => session[Symbol.dispose]();
  } catch (error) {
    closeConnection();
    throw error;
  }

  return new Response(null, {
    status: 101,
    webSocket: pair[1],
  });
}

async function handleCybernestPrivateRuntimeRequest(
    req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(req.url);

  if (url.pathname === SITE_LOGO_PATH) return serveSiteLogo(req, env.BLUEPRINT_CONTENT);
  if (url.pathname.startsWith(BLUEPRINT_SCREENSHOT_PATH_PREFIX)) {
    return serveBlueprintScreenshot(env, url.pathname.slice(BLUEPRINT_SCREENSHOT_PATH_PREFIX.length));
  }
  if (url.pathname === "/api/client-errors") return handleClientErrorRequest(req, env, ctx);
  if (url.pathname !== "/api") return new Response(null, {status: 404});
  if (req.method !== "GET" || req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response(null, {status: 400});
  }

  const proofConfig = cybernestConnectionProofConfig(env);
  if (proofConfig === null) return new Response(null, {status: 503});
  const origin = req.headers.get("Origin");
  if (origin === null || !proofConfig.allowedOrigins.has(origin)) {
    return new Response(null, {status: 403});
  }
  return newCybernestBootstrapWebSocketResponse(ctx, env, proofConfig);
}

// Returned by startGatekeeperLogin(). Wraps the PendingLogin DO so the client redeems the login
// result through a capability (this stub) rather than a guessable id — no login id is ever exposed
// to the client. The stub alone is not enough: receive() yields the token only once the popup has
// confirmed the attempt's ticket with the nonce (PublicApi.confirmLogin).
@validateRpc()
class LoginAttemptImpl extends RpcTarget implements LoginAttempt {
  constructor(private pending: DurableObjectStub<PendingLogin>) {
    super();
  }

  async receive(): Promise<string | null> {
    return await this.pending.receive();
  }
}

@validateRpc()
class PublicApiImpl extends RpcTarget implements PublicApi {
  users: DurableObjectNamespace<UserDurableObject>;

  constructor(private ctx: ExecutionContext, private env: Env,
      private abortSession: (reason: Error) => void,
      private accessSession: { payload: JWTPayload; jwt: string } | undefined,
      private cliAdminsOnly: boolean,
      private via: AdminVia) {
    super();
    this.users = this.ctx.exports.UserDurableObject;
  }

  // With `cliAdminsOnly` (`cf-os api` on a deployment, see the /api route), refuses the call unless
  // it signs in as a deployment admin, `user`. Every method calls it, the sign-ins once they know who
  // signs in, except the steps that only lead to a session token, which `authenticate` redeems.
  #limitCli(user?: DurableObjectId): void {
    let name = user?.name;
    if (this.cliAdminsOnly && !(name && isDeploymentAdmin(this.env, name))) {
      throw new Error(CLI_ADMINS_ONLY);
    }
  }

  async ping(): Promise<void> {
    this.#limitCli();
  }

  async getServerConfig(): Promise<ServerConfig> {
    this.#limitCli();
    return getServerConfig(this.env);
  }

  async startGatekeeperLogin(vendorId: string)
      : Promise<{ url: string; nonce: string; attempt: RpcStub<LoginAttempt> }> {
    if (!getAuthGatekeeperAllowlist(this.env).includes(vendorId)) {
      throw new Error(`Sign-in via "${vendorId}" is not enabled on this deployment.`);
    }
    const vendor = getAuthVendorBinding(this.env, vendorId);
    if (!vendor) throw new Error(`No such auth gatekeeper: ${vendorId}`);
    const desc = await vendor.describe();
    if (!desc.providesAuth) throw new Error(`"${vendorId}" does not provide authentication.`);

    // The PendingLogin DO is the rendezvous between this request, the (separate) OAuth-callback
    // invocation, and the popup's confirmLogin(). Its name is the hash of a secret only the popup
    // will hold, so confirmLogin can address it while the client side holds no id at all; the client
    // redeems through the `attempt` capability.
    const { secret, hash } = await newSecretToken();
    const pendingId = this.ctx.exports.PendingLogin.idFromName(hash);
    const pending = this.ctx.exports.PendingLogin.get(pendingId);
    // Mark the attempt as started before the gatekeeper can deliver to it, so receive() answers null
    // while it is still running instead of reporting it expired.
    await pending.begin();
    const callback = this.ctx.exports.LoginConnectCallbackImpl(
        { props: { pendingId: pendingId.toString(), vendorId } });
    // For most providers, sign-in needs only minimal scopes to verify the user's email (the grant is
    // transient); capability scopes are requested later via an explicit connectAccount. Cloudflare is
    // the exception: signing in with Cloudflare also links AI Gateway billing, so it requests and
    // persists the billing-only scope set up front.
    const options = vendorId === CLOUDFLARE_VENDOR_ID
      ? { scopes: "full" as const, resourceUrlPatterns: [] }
      : { scopes: "auth" as const };
    const { url } = await vendor.connectAccount(callback, options);
    // @ts-expect-error Cap'n Web RPC stubs and native RPC targets are compatible but the type
    //     system doesn't know this.
    return { url, nonce: secret.toHex(), attempt: new LoginAttemptImpl(pending) };
  }

  async confirmLogin(ticket: string, nonce: string): Promise<void> {
    // A nonce naming a DO that never began finds no result there and is refused as expired; reading
    // an empty DO creates nothing. The ticket is checked by confirm() itself.
    const nonceHash = await hashPresentedSecret(nonce);
    if (nonceHash === undefined) throw new Error(EXPIRED_MESSAGE);
    const id = this.ctx.exports.PendingLogin.idFromName(nonceHash);
    await this.ctx.exports.PendingLogin.get(id).confirm(ticket);
  }

  async authenticate(token: string): Promise<AuthenticatedApi> {
    let split = token.split(':');
    if (split.length !== 2) {
      throw createAuthError(AUTH_ERROR_CODES.invalidSessionToken);
    }

    let userId = this.users.idFromName(split[0]);
    await this.users.get(userId).authenticate(split[1]);
    this.#limitCli(userId);
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "session_token",
    });
    return new AuthenticatedApiImpl(this.ctx, this.env, userId, this.abortSession, this.via);
  }

  async authenticateFromCfAccess(): Promise<AuthenticatedApi> {
    if (!this.accessSession) {
      throw createAuthError(AUTH_ERROR_CODES.notAuthenticatedWithAccess);
    }

    let email = this.accessSession.payload.email as string;
    let userId = this.users.idFromName(email);
    this.#limitCli(userId);
    let signupsEnabled = (await readAdminConfig(this.env)).signupsEnabled;
    let accountCreated =
        await this.users.get(userId).authenticateFromCfAccess(email, signupsEnabled);
    if (accountCreated) {
      recordAnalytics(this.ctx, this.env, {
        event_name: "account_created",
        user_id: userId.toString(),
        source: "cf_access",
      });
    }
    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: userId.toString(),
      source: "cf_access",
    });
    return new AuthenticatedApiImpl(this.ctx, this.env, userId, this.abortSession, this.via,
        { jwt: this.accessSession.jwt, expiresAt: (this.accessSession.payload.exp ?? 0) * 1000 });
  }

  async login(username: string, passwordHash: Uint8Array): Promise<string | null> {
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password login is disabled on this deployment. Use a sign-in option.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let token = await this.users.get(id).login(passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "user_authenticated",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async createAccount(username: string, displayName: string, passwordHash: Uint8Array)
      : Promise<string | null> {
    this.#limitCli();
    if (this.env.CF_ACCESS_AUD) {
      throw new Error("This deployment requires Cloudflare Access authentication.");
    }
    if (!isPasswordAuthEnabled(this.env)) {
      throw new Error("Password signup is disabled on this deployment. Use a sign-in option.");
    }
    if (!(await readAdminConfig(this.env)).signupsEnabled) {
      throw new Error("New signups are currently disabled on this deployment.");
    }

    username = normalizeUsername(username);

    let id = this.users.idFromName(username);
    let user = this.users.get(id);

    let token = await user.createAccount(username, displayName, passwordHash);
    if (!token) return null;

    recordAnalytics(this.ctx, this.env, {
      event_name: "account_created",
      user_id: id.toString(),
      source: "password",
    });

    return `${username}:${token}`;
  }

  async getBlueprint(id: string): Promise<BlueprintPublicInfo | null> {
    this.#limitCli();
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) return null;

    return publicBlueprintInfo(id, kvRecord.metadata);
  }

  async downloadBlueprint(id: string): Promise<ReadableStream<Uint8Array>> {
    this.#limitCli();
    let kvRecord = await readBlueprintKvRecord(this.env, id);
    if (!kvRecord) throw new Error("Blueprint not found.");

    let r2Object = await this.env.BLUEPRINT_CONTENT.get(blueprintContentKey(id, kvRecord.metadata));
    if (!r2Object) throw new Error("Blueprint content not found in R2.");

    let metadata = { ...kvRecord.metadata };
    delete metadata.screenshot;

    return buildBlueprintArchiveStream(metadata, r2Object.body, r2Object.size);
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (isCybernestPrivateRuntime(env)) {
      return handleCybernestPrivateRuntimeRequest(req, env, ctx);
    }

    let url = new URL(req.url);

    // Read on every request, off the critical path: a failure only means the next request reports
    // it again. Only the update status of a deployment the deploy flow installed reads the tag, so
    // any other deployment skips the call. A session's RPCs travel over one WebSocket, so the
    // browser POSTs to ROUTER_TAG_PROBE_PATH before reading the status, which answers once this
    // isolate's report of the tag it carries is recorded, whichever request started that report.
    let routerTag = routerVersionTag(req.headers);
    let now = Date.now();
    if (routerTag !== undefined && deployServiceInstall(env) !== null &&
        (routerTag !== routerTagReport?.tag ||
            now - routerTagReport.at >= ROUTER_TAG_REPORT_INTERVAL_MS)) {
      let recorded = ctx.exports.AdminSettings.getByName("").recordRouterTag(routerTag)
          .catch((err: unknown) => {
            if (routerTagReport === report) routerTagReport = undefined;
            logger.warn("failed to record the router's version tag", {
              event: "deployment.router-tag.record.failed", error: err,
            });
          });
      let report = { tag: routerTag, at: now, recorded };
      routerTagReport = report;
      ctx.waitUntil(recorded);
    }
    if (url.pathname === ROUTER_TAG_PROBE_PATH && req.method === "POST") {
      if (routerTag !== undefined && routerTagReport?.tag === routerTag) {
        await routerTagReport.recorded;
      }
      return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === VERSION_PATH && req.method === "GET") {
      return Response.json({ version: backendVersion(env) ?? null },
          { headers: { "Cache-Control": "no-store" } });
    }

    if (url.pathname === SITE_LOGO_PATH) {
      return serveSiteLogo(req, env.BLUEPRINT_CONTENT);
    }

    if (url.pathname.startsWith(BLUEPRINT_SCREENSHOT_PATH_PREFIX)) {
      let blueprintId = url.pathname.slice(BLUEPRINT_SCREENSHOT_PATH_PREFIX.length);
      return serveBlueprintScreenshot(env, blueprintId);
    }

    // Sign-in via authentication gatekeepers happens entirely within each gatekeeper Worker (the
    // OAuth redirect lands on `/gatekeeper/<name>/oauth`); the result is bridged back to the waiting
    // browser via the `attempt` stub from PublicApi.startGatekeeperLogin(). So the backend no longer
    // hosts /auth/* callbacks.

    if (url.pathname === "/api/client-errors") {
      return handleClientErrorRequest(req, env, ctx);
    }

    if (url.pathname === "/api/device-session/callback") {
      let expectedUserDoId: string | undefined;
      if (env.CF_ACCESS_AUD) {
        const payload = await verifyCfAccessJwt(req, env);
        if (typeof payload?.email !== "string" || payload.email.length === 0) {
          return new Response("Invalid CF access JWT.", {
            status: 403,
            headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
          });
        }
        expectedUserDoId = ctx.exports.UserDurableObject.idFromName(payload.email).toString();
      }
      return deviceSessionCallback(req, async (userDoId, state, ticket) => {
        let id: DurableObjectId;
        try {
          id = ctx.exports.UserDurableObject.idFromString(userDoId);
        } catch {
          return null;
        }
        return await ctx.exports.UserDurableObject.get(id).consumeDeviceSessionHandoff(state, ticket);
      }, expectedUserDoId);
    }

    if (url.pathname === "/api") {
      // Make sure the bundled blueprints are installed. The AdminSettings DO doesn't wake
      // merely because someone deployed, so the install needs a trigger; hanging it off API
      // traffic means a fresh deployment is provisioned by its first visitor. Fire-and-forget,
      // and the DO is idempotent.
      if (!bundledBlueprintInstallStarted) {
        bundledBlueprintInstallStarted = true;
        ctx.waitUntil(ctx.exports.AdminSettings.getByName("").ensureBundledBlueprintsInstalled()
            .then((complete: boolean) => {
              // A partial install resolves rather than throwing, and nothing else will call the DO
              // from here, so clearing this is the whole retry: one bad archive would otherwise
              // leave the deployment half-provisioned for as long as the isolate lives.
              if (!complete) bundledBlueprintInstallStarted = false;
            })
            .catch((err: unknown) => {
              // Likewise let the next request try again. The DO coalesces concurrent callers, so a
              // retry costs one comparison once it succeeds.
              bundledBlueprintInstallStarted = false;
              logger.warn("failed to install bundled blueprints", {
                event: "formats.install.trigger.failed", error: err,
              });
            }));
      }

      let accessSession: { payload: JWTPayload; jwt: string } | undefined;

      if (env.CF_ACCESS_AUD) {
        if (req.headers.get("Origin") !== url.origin) {
          return new Response("Cross-origin API access not allowed.", { status: 403 });
        }

        const payload = await verifyCfAccessJwt(req, env);
        if (!payload) return new Response("Invalid CF access JWT.", { status: 403 });

        if (!payload.email) {
          return new Response("Access JWT didn't specify email address.", { status: 403 });
        }

        accessSession = {
          payload,
          jwt: req.headers.get("cf-access-jwt-assertion")!,
        };
      }

      // HACK: Implement `abortSession` callback by closing the websocket.
      // TODO: When ctx.abort() becomes non-experimental, consider using that instead.
      let abortController = new AbortController();
      let abortSession = (reason: Error) => {
        // Closing the socket fails no invocation, so nothing else logs this.
        logger.warn("aborting api session", { event: "session.abort", error: reason });
        abortController.abort(reason);
      };

      // `cf-os api` names itself in its User-Agent, and on a deployment (any WORKSHOP_ENVIRONMENT
      // but "development" or "test") it may act only as a deployment admin (PublicApiImpl's
      // #limitCli). A speed bump against casual use, not a boundary: a client can send any
      // User-Agent, and the API's own checks authorize. For the same reason the User-Agent only
      // labels admin audit records (AdminVia).
      let local = env.WORKSHOP_ENVIRONMENT === "development" || env.WORKSHOP_ENVIRONMENT === "test";
      let cli = CF_OS_CLI_USER_AGENT.test(req.headers.get("User-Agent") ?? "");

      return await newWorkersRpcResponse(req,
          new PublicApiImpl(ctx, env, abortSession, accessSession,
              !local && cli, cli ? "cli" : "api"),
          { abortSignal: abortController.signal });
    }

    if (env.ASSETS) return serveWorkshopPage(req, env.ASSETS);
    return new Response("Not Found", {status: 404});
  }
} satisfies ExportedHandler<Env>;

// Extend Cap'n Web's RpcSessionOptions with an AbortSignal.
//
// TODO: Consider adding this feature to Cap'n Web. However, we might not actually need it for
//   long: ctx.abort() will soon be available non-experimentally, in which case we can just use
//   that instead.
type ExtendedRpcSessionOptions = RpcSessionOptions & {
  // Abort WebSocket sessions when this AbortSignal is aborted. (No effect on HTTP batch sessions.)
  abortSignal: AbortSignal;
};

// Clone of newWorkersRpcResponse() from Cap'n Web, except the `options` has been extended with
// `abortSignal`.
async function newWorkersRpcResponse(
    request: Request, localMain: any, options?: ExtendedRpcSessionOptions) {
  if (request.method === "POST") {
    let response = await newHttpBatchRpcResponse(request, localMain, options);
    // Since we're exposing the same API over WebSocket, too, and WebSocket always allows
    // cross-origin requests, the API necessarily must be safe for cross-origin use (e.g. because
    // it uses in-band authorization, as recommended in the readme). So, we might as well allow
    // batch requests to be made cross-origin as well.
    response.headers.set("Access-Control-Allow-Origin", "*");
    return response;
  } else if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
    return newWorkersWebSocketRpcResponse(request, localMain, options);
  } else {
    return new Response("This endpoint only accepts POST or WebSocket requests.", { status: 400 });
  }
}

function newWorkersWebSocketRpcResponse(
    request: Request, localMain?: any, options?: ExtendedRpcSessionOptions): Response {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("This endpoint only accepts WebSocket requests.", { status: 400 });
  }

  let pair = new WebSocketPair();
  let server = pair[0];
  server.accept()
  let stub = newWebSocketRpcSession(server, localMain, options);

  // -- ADDED FOR GADGETS --
  if (options?.abortSignal) {
    if (options.abortSignal.aborted) {
      stub[Symbol.dispose]();
    } else {
      options.abortSignal.addEventListener("abort", () => {
        stub[Symbol.dispose]();
      });
    }
  }
  // -- END ADDED FOR GADGETS --

  return new Response(null, {
    status: 101,
    webSocket: pair[1],
  });
}
