import { conflict, missing } from "../errors.js";
import type { Corpus } from "../storage/corpus.js";
import type { Workspace } from "../editing/workspace.js";
import { checkPlan, createPlan, MAX_CANDIDATES, readIssue } from "./plan.js";
import { packPartition } from "./payload.js";
import { readPolicy, type Partition, type SplitPolicy } from "./split.js";
import type { QuantityWorkspace } from "../quantity/workspace.js";
import type { QuantityLeakageReport } from "../quantity/leakage.js";

export class Editions {
  constructor(
    private readonly corpus: Corpus,
    private readonly workspace: Workspace,
    private readonly clock: () => string,
    private readonly quantities: QuantityWorkspace,
  ) {}

  private compile(policy: SplitPolicy) {
    const taxonomy = this.workspace.taxonomy(policy.taxonomy);
    const candidates = this.corpus.candidates(policy.taxonomy, MAX_CANDIDATES + 1);
    return createPlan(taxonomy, policy, candidates);
  }

  private quantityReport(policy: SplitPolicy, plan: ReturnType<typeof createPlan>): QuantityLeakageReport {
    return this.quantities.leakage(policy.taxonomy, plan);
  }

  preview(value: unknown) {
    const policy = readPolicy(value);
    const { fingerprint, manifest, blocks, rows } = this.compile(policy);
    const quantity = this.quantityReport(policy, { rows } as ReturnType<typeof createPlan>);
    return { fingerprint, manifest, blocks, quantity, ready: blocks.length === 0 };
  }

  issue(value: unknown, actor: string) {
    const command = readIssue(value);
    if (this.corpus.release(command.id)) {
      conflict("release_exists", "发行编号已存在");
    }
    const plan = this.compile(command.policy);
    checkPlan(plan, command.fingerprint);
    this.corpus.addRelease(command.id, actor, this.clock(), plan);
    const quantityRows = plan.rows
      .map((row) => {
        const decision = this.corpus.quantityDecision(row.itemId, row.revision);
        return decision ? { itemId: row.itemId, revision: row.revision, partition: row.partition, document: decision } : null;
      })
      .filter((row): row is NonNullable<typeof row> => row !== null);
    this.corpus.addReleaseQuantity(command.id, quantityRows);
    return this.detail(command.id);
  }

  detail(id: string) {
    const release = this.corpus.release(id) ?? missing("发行");
    return { ...release, downloadable: release.withdrawnMembers === 0 };
  }

  list(options: { after: string; limit: number; taxonomy?: string }) {
    if (options.taxonomy) {
      this.workspace.taxonomy(options.taxonomy);
    }
    const rows = this.corpus.releases(options.after, options.limit + 1, options.taxonomy);
    const items = rows.slice(0, options.limit).map((row) => ({ ...row, downloadable: row.withdrawnMembers === 0 }));
    return { items, next: rows.length > options.limit ? items.at(-1)!.id : null };
  }

  export(id: string, partition: Partition): string {
    const release = this.detail(id);
    if (!release.downloadable) {
      conflict("release_withheld", "该发行含已撤回语料，请查阅发行清单并重新发行");
    }
    return packPartition(this.corpus.releaseRows(id, partition), release.manifest, partition);
  }

  quantityRows(id: string, partition: Partition) {
    this.detail(id);
    return this.corpus.releaseQuantity(id).filter((row) => row.partition === partition);
  }
}
