import {
  computeActionVersionHash,
  verifyActionProposal,
  type ActionSignerKey,
} from "@dev-mesh/application";
import type { DeviceAuth, IActionPort } from "@dev-mesh/domain/repositories";
import type { ActionRecord, LocalCredentials } from "@dev-mesh/domain/schemas";
import type { ActionsStore, PolicyStore } from "../storage/policy";
import { sanitizingLogger } from "../sanitize";
import type { RunnerLogger } from "./actionRunner";

export interface ProposalSyncDeps {
  readonly plane: Pick<IActionPort, "listActions" | "setApprovalStatus">;
  readonly actions: ActionsStore;
  readonly policy: PolicyStore;
  readonly ownerKeys: () => readonly ActionSignerKey[];
  readonly credentials: () => Promise<LocalCredentials>;
  readonly auth: (credentials: LocalCredentials) => Promise<DeviceAuth>;
  readonly now: () => number;
  readonly log: RunnerLogger;
}

/**
 * Looks at the control plane's copy of THIS host's actions and decides, on the
 * host, what to do with each edit (`verifyActionProposal`):
 *
 * - an edit nobody on this machine approved stays `pending_approval` and is
 *   announced once (`dev-mesh approve` is the way forward);
 * - with `trustOwners` on AND a valid pinned-owner signature over exactly that
 *   hash, the edit is applied here and approved;
 * - the control plane's own `approved` flag never changes what is executed:
 *   the runner only runs what `actions.json` holds.
 */
export class ProposalSync {
  private readonly announced = new Set<string>();
  private readonly log: RunnerLogger;

  constructor(private readonly deps: ProposalSyncDeps) {
    this.log = sanitizingLogger(deps.log);
  }

  async run(): Promise<void> {
    const credentials = await this.deps.credentials();
    const auth = await this.deps.auth(credentials);
    const listed = await this.deps.plane.listActions(auth, {
      targetDeviceId: credentials.deviceId,
    });
    if (listed.error) return;
    const { policy } = await this.deps.policy.load();
    for (const row of listed.data) {
      await this.consider(row, credentials, auth, policy);
    }
  }

  private async consider(
    row: ActionRecord,
    credentials: LocalCredentials,
    auth: DeviceAuth,
    policy: Awaited<ReturnType<PolicyStore["load"]>>["policy"],
  ): Promise<void> {
    const local = await this.deps.actions.bySlug(row.slug);
    const localHash =
      local !== null && (await this.deps.actions.integrity(local))
        ? local.approvedVersionHash
        : null;

    if (local !== null && localHash === row.versionHash) {
      // Identical definition: remember which control-plane row it is, and heal a
      // `pending_approval` flag left by an interrupted approval.
      if (local.actionId !== row.id) await this.deps.actions.bindActionId(row.slug, row.id);
      if (row.approvalStatus !== "approved") {
        await this.deps.plane.setApprovalStatus(auth, {
          actionId: row.id,
          versionHash: row.versionHash,
          status: "approved",
        });
      }
      return;
    }
    if (row.approvalStatus !== "pending_approval") return;

    if (local !== null && local.actionId !== undefined && local.actionId !== row.id) {
      const key = `${row.id}:bound`;
      if (!this.announced.has(key)) {
        this.announced.add(key);
        this.log.warn(
          `action "${row.slug}": the control plane lists it under another id than the one bound here; ignoring it`,
        );
      }
      return;
    }
    const highWaterMs = await this.deps.actions.proposalMark(credentials.deviceId, row.id);
    const decision = await verifyActionProposal({
      proposal: {
        workspaceId: credentials.workspaceId,
        actionId: row.id,
        targetDeviceId: row.targetDeviceId,
        proposerDeviceId: row.proposedByDeviceId,
        definition: row,
        versionHash: row.versionHash,
        proposerSignature: row.proposerSignature,
        proposedAt: row.proposedAt,
      },
      localApprovedAction:
        local === null
          ? null
          : {
              actionId: local.actionId ?? "",
              approvalStatus: "approved",
              definition: local.definition,
              ...(local.lastProposalIssuedAt !== undefined
                ? { lastProposalIssuedAt: local.lastProposalIssuedAt }
                : {}),
            },
      ownerPublicKeys: this.deps.ownerKeys(),
      policy,
      workspaceId: credentials.workspaceId,
      runnerDeviceId: credentials.deviceId,
      nowMs: this.deps.now(),
      highWaterMs,
    });

    if (decision.decision === "approve") {
      // Write exactly what was verified and signed, under the SIGNED slug.
      if ((await computeActionVersionHash(decision.definition)) !== decision.versionHash) return;
      await this.deps.actions.approve(decision.definition, {
        actionId: row.id,
        proposal: { hostDeviceId: credentials.deviceId, proposedAt: row.proposedAt as number },
      });
      const set = await this.deps.plane.setApprovalStatus(auth, {
        actionId: row.id,
        versionHash: decision.versionHash,
        status: "approved",
      });
      this.log.info(
        `action "${decision.definition.slug}": applied an owner-signed edit (trustOwners), now ${decision.versionHash.slice(0, 12)}${set.error ? " (could not tell the control plane yet)" : ""}`,
      );
      return;
    }

    const key = `${row.id}:${row.versionHash}`;
    if (this.announced.has(key)) return;
    this.announced.add(key);
    if (decision.decision === "pending_approval") {
      this.log.warn(
        `action "${row.slug}" was edited remotely and is waiting for approval on this machine (${decision.reason}): run \`dev-mesh approve ${row.id}\``,
      );
    } else if (decision.decision === "reject") {
      this.log.warn(
        `action "${row.slug}": the remote definition is corrupt (${decision.reason}); ignoring it`,
      );
    }
  }
}
