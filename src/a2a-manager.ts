import { PEER_SIGNATURE_HEADER } from './a2a.js';
import { log } from './logger.js';
import type { AuditLog, NetworkStore, PeerStatus } from './network.js';

export type NotifyFn = (text: string) => Promise<void>;
export type ReplyFn = (chatId: number | string, text: string) => Promise<void>;

export interface JoinRequest {
  id: string;
  cardUrl: string;
  card?: Record<string, unknown>;
}

export interface A2aManagerOptions {
  network: NetworkStore;
  selfId: string;
  /** Notify the owner on all configured channels (first response wins). */
  notify: NotifyFn;
  /** This agent's public card URL, sent to peers during join. */
  selfCardUrl?: string;
  /** This agent's own Agent Card, sent to peers during join. */
  selfCard?: Record<string, unknown>;
  /** Optional audit trail for membership events. */
  audit?: AuditLog;
  /** Called whenever an operator approval changes membership status. */
  onMembershipChanged?: () => Promise<void>;
  /**
   * Signs the raw registry announce body when we hold a pairing secret
   * for the registry; omit the header otherwise (registry-peer semantics
   * stay unchanged). Wired from the bridge using the registry peer record.
   */
  signer?: (body: string) => string | undefined;
}

const MAX_PENDING_PEERS = 100;

const STATUS_ICON: Record<string, string> = {
  approved: '✅',
  pending: '⏳',
  rejected: '❌',
  ignored: '🔕',
  revoked: '🚫',
};

/**
 * Network membership management: pairing requests, owner approval,
 * and the /a2a command family. Answered by the bridge — commands never
 * reach the agent. This is deployment glue around the A2A protocol:
 * the spec standardizes cards and tasks, not how owners grant trust.
 */
export class A2aManager {
  reply: ReplyFn = async () => {};
  private network: NetworkStore;
  private selfId: string;
  private notify: NotifyFn;
  private selfCardUrl?: string;
  private selfCard?: Record<string, unknown>;
  private audit?: AuditLog;
  onMembershipChanged?: () => Promise<void>;
  private signer?: (body: string) => string | undefined;

  constructor(opts: A2aManagerOptions) {
    this.network = opts.network;
    this.selfId = opts.selfId;
    this.notify = opts.notify;
    this.selfCardUrl = opts.selfCardUrl;
    this.selfCard = opts.selfCard;
    this.audit = opts.audit;
    this.signer = opts.signer;
    if (opts.onMembershipChanged) this.onMembershipChanged = opts.onMembershipChanged;
  }

  /**
   * Registers an inbound join request as a pending peer and notifies
   * the owner. Already-approved peers are silently acknowledged.
   */
  async handleJoinRequest(req: JoinRequest): Promise<void> {
    const existing = this.network.getPeer(req.id);
    if (existing && existing.status === 'approved') return;

    if (!existing && this.network.listPeers('pending').length >= MAX_PENDING_PEERS) {
      this.audit?.write({ event: 'join_rejected', peer: req.id, detail: 'pending cap reached' });
      log.warn(
        `A2A join from '${req.id}' dropped — pending peer cap (${MAX_PENDING_PEERS}) reached`
      );
      return;
    }

    if (!existing) {
      this.network.upsertPeer({
        id: req.id,
        cardUrl: req.cardUrl,
        card: req.card,
        status: 'pending',
        source: 'discovered',
      });
    }
    this.network.save();
    this.audit?.write({ event: 'join_request', peer: req.id, detail: req.cardUrl });

    const skills = Array.isArray(req.card?.skills)
      ? (req.card.skills as Array<{ id: string }>).map((s) => s.id).join(', ')
      : 'none declared';
    await this.notify(
      `🔎 Network join request\n` +
        `Peer: ${req.card?.name ?? req.id} (${req.id})\n` +
        `Skills: ${skills}\n\n` +
        `/a2a approve ${req.id} · /a2a reject ${req.id} · /a2a ignore ${req.id}`
    );
    log.info(`A2A join request from '${req.id}' — pending owner approval`);
  }

  /**
   * Outbound join: POSTs our card to the peer's /a2a/join endpoint.
   * Completes when the peer's owner approves and it confirms us back.
   */
  async joinPeer(id: string): Promise<void> {
    const peer = this.network.getPeer(id);
    if (!peer) throw new Error(`Unknown peer: ${id}`);
    const base = new URL(peer.cardUrl).origin;
    this.audit?.write({ event: 'join_sent', peer: id, detail: peer.cardUrl });
    const res = await fetch(`${base}/a2a/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: this.selfId, cardUrl: this.selfCardUrl, card: this.selfCard }),
    });
    if (!res.ok) throw new Error(`join failed: HTTP ${res.status}`);
  }

  /**
   * Inbound confirmation: the peer's owner approved us and it called back.
   * Informational only — remote confirm input never grants trust (audit
   * SEC-01 / plan 002): the operator's `/a2a approve` is the only path to
   * `approved`, and the goal status here is a peer that is already
   * approved by our operator recording our confirm-back.
   *
   * `peerSecret` is the pairing token the peer issued for us (used when we
   * sign requests to them). It crosses the network exactly once, inside
   * the approve→confirm POST. A first-message MITM on a plain-HTTP LAN
   * could capture it — accepted tradeoff for LAN deployments without TLS
   * (Plan 001 / audit SEC-02); transport hardening is out of scope here.
   */
  async handleConfirm(peerId: string, peerSecret?: string): Promise<void> {
    const peer = this.network.getPeer(peerId);
    // Store peerSecret for the mirrored side only if we hold none
    // (pre-001 behavior kept): the far side may confirm after our own
    // operator approval carried it, so this is kept for approved peers too.
    let dirty = false;
    if (peer && peerSecret && !peer.auth) {
      peer.auth = { secret: peerSecret, issuedAt: new Date().toISOString() };
      dirty = true;
    }
    this.audit?.write({ event: 'peer_confirmed_by_peer', peer: peerId });
    if (peer?.status !== 'approved') {
      // informational only — never mutate trust from remote input
      if (dirty) this.network.save();
      await this.notify(
        `ℹ️ ${peerId} acknowledged us (local status unchanged: ` +
          `${peer?.status ?? 'unknown'}). Owner action: /a2a approve ${peerId}.`
      );
      return;
    }
    // approved already (operator did it): record lastSeen and confirm
    // back done silently
    peer.lastSeen = new Date().toISOString();
    this.network.save();
  }

  /**
   * Notifies the owner about newly discovered peers (not yet joined).
   */
  async notifyDiscovered(peers: Array<{ id: string; cardUrl: string }>): Promise<void> {
    const pendingCount = this.network.listPeers('pending').length;
    const fresh = peers
      .filter((p) => !this.network.getPeer(p.id))
      .slice(0, Math.max(0, MAX_PENDING_PEERS - pendingCount));
    for (const p of fresh) {
      this.network.upsertPeer({
        id: p.id,
        cardUrl: p.cardUrl,
        status: 'pending',
        source: 'discovered',
      });
    }
    if (fresh.length === 0) return;
    this.network.save();
    for (const p of fresh)
      this.audit?.write({ event: 'peer_discovered', peer: p.id, detail: p.cardUrl });
    await this.notify(
      `🔎 Discovered ${fresh.length} agent(s) on the network:\n` +
        fresh.map((p) => `  • ${p.id} (${p.cardUrl})`).join('\n') +
        `\n\nTo request membership: /a2a join <id>`
    );
  }

  /**
   * Startup reminder: pending join requests survive restarts and must
   * not be silently forgotten.
   */
  async remindPending(): Promise<void> {
    const pending = this.network.listPeers('pending');
    if (pending.length === 0) return;
    await this.notify(
      `⏰ ${pending.length} pending join request(s):\n` +
        pending.map((p) => `  • ${p.id}`).join('\n') +
        '\n\n/a2a approve|reject|ignore <id>'
    );
  }

  /**
   * Fetches a peer's real Agent Card (well-known URI) into its record and
   * updates lastSeen. Failures are silent — a down peer is not an error.
   */
  async refreshPeerCard(id: string): Promise<void> {
    const peer = this.network.getPeer(id);
    if (!peer?.cardUrl) return;
    try {
      const res = await fetch(peer.cardUrl);
      if (res.ok) {
        peer.card = (await res.json()) as Record<string, unknown>;
        peer.lastSeen = new Date().toISOString();
        this.network.save();
      }
    } catch {
      // peer offline — leave record untouched
    }
  }

  /**
   * Announces this agent to a curated registry (discovery-only role).
   * When a signing callback is wired and it returns a signature, the
   * signature header accompanies the announce; without a secret the
   * announce is sent unsigned (registry-peer semantics unchanged).
   */
  async announceToRegistry(registryUrl: string): Promise<void> {
    const base = registryUrl.replace(/\/$/, '');
    const body = JSON.stringify({
      id: this.selfId,
      cardUrl: this.selfCardUrl,
      card: this.selfCard,
    });
    const signature = this.signer?.(body);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (signature) {
      headers[PEER_SIGNATURE_HEADER] = signature;
    }
    await fetch(`${base}/a2a/registry/announce`, {
      method: 'POST',
      headers,
      body,
    });
  }

  /** Handles the /a2a command family. Returns false for other commands. */
  async handleCommand(text: string, chatId: number | string): Promise<boolean> {
    const parts = text.slice(1).split(/\s+/);
    if (parts[0] !== 'a2a') return false;

    const sub = parts[1] ?? '';
    const arg = parts[2];

    switch (sub) {
      case '':
        return this._status(chatId);
      case 'pending':
        return this._list(chatId, 'pending');
      case 'peers':
        return this._list(chatId, 'approved');
      case 'join':
        return this._join(chatId, arg);
      case 'approve':
      case 'reject':
      case 'ignore':
      case 'revoke':
        return this._setStatus(chatId, arg, sub);
      case 'card':
        return this._card(chatId);
      default:
        await this.reply(
          chatId,
          'Usage: /a2a [pending|peers|approve|reject|ignore|revoke|card] <id>'
        );
        return true;
    }
  }

  private async _status(chatId: number | string): Promise<boolean> {
    const lines = [`🌐 A2A · ${this.selfId}`, ''];
    let n = 0;
    let firstPending: string | undefined;
    for (const status of ['approved', 'pending', 'ignored', 'revoked'] as const) {
      const peers = this.network.listPeers(status);
      if (peers.length === 0) continue;
      lines.push(`${status} (${peers.length})`);
      for (const p of peers) {
        n += 1;
        if (status === 'pending' && !firstPending) firstPending = p.id;
        const age = p.lastSeen ? ` · seen ${_peerAge(p.lastSeen)}` : '';
        lines.push(`${n}. ${p.id}${age}`);
      }
    }
    if (this.network.listPeers().length === 0) lines.push('No peers yet');
    if (firstPending) lines.push('', `_approve:_ /a2a approve ${firstPending}`);
    await this.reply(chatId, lines.join('\n'));
    return true;
  }

  private async _list(chatId: number | string, status: 'pending' | 'approved'): Promise<boolean> {
    const peers = this.network.listPeers(status);
    const text =
      peers.length === 0
        ? `No ${status} peers.`
        : peers.map((p, i) => `${i + 1}. ${p.id} · ${p.cardUrl}`).join('\n');
    await this.reply(chatId, text);
    return true;
  }

  private async _setStatus(
    chatId: number | string,
    id: string | undefined,
    action: 'approve' | 'reject' | 'ignore' | 'revoke'
  ): Promise<boolean> {
    if (!id) {
      await this.reply(chatId, `Usage: /a2a ${action} <peer-id>`);
      return true;
    }
    const targets: Record<string, PeerStatus> = {
      approve: 'approved',
      reject: 'rejected',
      ignore: 'ignored',
      revoke: 'revoked',
    };
    const target = targets[action];
    try {
      this.network.setStatus(id, target);
      this.network.save();
      this.audit?.write({ event: `peer_${target}`, peer: id });
      await this.reply(chatId, `${STATUS_ICON[target]} ${id} → ${target}`);
      // Double opt-in completion: tell the requester we approved them.
      if (action === 'approve') {
        const peer = this.network.getPeer(id);
        if (peer?.cardUrl) {
          // Issue (or reuse) the pairing secret for this peer and send it
          // in the confirm body. It crosses the wire exactly once, in this
          // POST: a first-message MITM on a plain-HTTP LAN could capture
          // it — accepted tradeoff for LAN deployments without TLS
          // (Plan 001 / audit SEC-02). The secret is never logged and
          // never appears in card or peers API responses.
          const secret = this.network.issuePeerAuth(id);
          const base = new URL(peer.cardUrl).origin;
          await fetch(`${base}/a2a/confirm`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: this.selfId, peerSecret: secret }),
          }).catch(() => {});
        }
        await this.onMembershipChanged?.();
      }
    } catch (err) {
      await this.reply(chatId, `⚠️ ${(err as Error).message}`);
    }
    return true;
  }

  private async _join(chatId: number | string, id: string | undefined): Promise<boolean> {
    if (!id) {
      await this.reply(chatId, 'Usage: /a2a join <peer-id>');
      return true;
    }
    try {
      await this.joinPeer(id);
      await this.reply(
        chatId,
        `📨 Join request sent to ${id} — waiting for their owner's approval.`
      );
    } catch (err) {
      await this.reply(chatId, `⚠️ ${(err as Error).message}`);
    }
    return true;
  }

  private async _card(_chatId: number | string): Promise<boolean> {
    await this.reply(_chatId, `Card endpoint: /.well-known/agent-card.json (id: ${this.selfId})`);
    return true;
  }
}

/** Compact age label for a peer's lastSeen ISO timestamp. */
function _peerAge(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return iso.slice(0, 10);
}
