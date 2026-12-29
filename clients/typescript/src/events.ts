/** Types for webhook and SSE events. Mirrors the JSON Schemas in `schemas/events/`. */

export interface EventPayloadMap {
  /** Role granted to an account. */
  role_granted: {
    role: string;
    account: string;
    sender: string;
  };
  /** Role revoked from an account. */
  role_revoked: {
    role: string;
    account: string;
    sender: string;
  };
  /** Admin role of a role changed. */
  role_admin_changed: {
    role: string;
    previous_admin_role: string;
    admin_role: string;
    sender: string;
  };
  /** Player registered a profile. */
  player_registered: {
    player_id: string;
    wallet: string;
    on_chain_player_id?: string;
    position?: string | null;
    region?: string | null;
    metadata_uri?: string | null;
    metadataUri?: string | null;
  };
  /** Player profile metadata updated. */
  profile_updated: {
    player_id: string;
    on_chain_player_id?: string;
    metadata_uri?: string | null;
    wallet?: string;
  };
  /** Milestone submitted by a validator. */
  milestone_submitted: {
    player_id: string;
    milestone_id: string;
    on_chain_player_id?: string;
    validator?: string;
    milestone_type?: string;
    evidence_uri?: string;
    evidence_hash?: string;
  };
  /** Milestone approved. */
  milestone_approved: {
    player_id: string;
    milestone_id: string;
    on_chain_player_id?: string;
    validator?: string;
    new_level?: number | string;
  };
  /** Milestone rejected. */
  milestone_rejected: {
    player_id: string;
    milestone_id: string;
    on_chain_player_id?: string;
    validator?: string;
    reason?: string | null;
  };
  /** Scout purchased or renewed a subscription. */
  scout_subscribed: {
    scout: string;
    tier: string;
    duration_ledgers?: number | string;
    expiry_ledger?: number | string;
    expires_at?: number | null;
    tx_hash?: string;
    timestamp?: string;
  };
  /** Scout cancelled a subscription. */
  subscription_cancelled: {
    scout: string;
    tier?: string;
    cancelled_at?: string;
    tx_hash?: string;
    timestamp?: string;
  };
  /** Scout paid to contact a player. */
  contact_unlocked: {
    scout: string;
    player_id: string;
    on_chain_player_id?: string;
    tx_hash?: string;
    timestamp?: string;
  };
  /** Scout and player connected. */
  connection_created: {
    scout: string;
    player_id: string;
    on_chain_player_id?: string;
    connection_type?: string;
  };
  /** Scout logged a trial offer. */
  trial_offer_logged: {
    scout: string;
    player_id: string;
    on_chain_player_id?: string;
    offer_id?: string;
    details_uri?: string;
    tx_hash?: string;
    timestamp?: string;
  };
  /** Player accepted a trial offer. */
  trial_offer_accepted: {
    offer_id: string;
    scout?: string;
    player_id?: string;
    timestamp?: string;
  };
  /** Player rejected a trial offer. */
  trial_offer_rejected: {
    offer_id: string;
    scout?: string;
    player_id?: string;
    reject_reason?: string | null;
    timestamp?: string;
  };
  /** Scout cancelled a trial offer. */
  trial_offer_cancelled: {
    offer_id: string;
    scout?: string;
    player_id?: string;
    timestamp?: string;
  };
  /** Platform fees withdrawn. */
  fees_withdrawn: {
    amount: string;
    admin?: string;
    recipient?: string;
    token?: string;
    tx_hash?: string;
  };
  /** Player deactivated. */
  player_deactivated: {
    player_id: string;
    wallet?: string;
    reason?: string | null;
  };
  /** Player reactivated. */
  player_reactivated: {
    player_id: string;
    wallet?: string;
  };
  /** Player tokens issued. */
  token_issued: {
    player_id: string;
    total_supply: string;
    on_chain_player_id?: string;
    issued_ledger?: number | string;
  };
  /** Player tokens bought. */
  token_bought: {
    player_id: string;
    buyer: string;
    amount: string;
    on_chain_player_id?: string;
    total_supply?: string;
  };
  /** Player token fee distributed. */
  token_fee_distributed: {
    player_id: string;
    amount: string;
    on_chain_player_id?: string;
    holder?: string;
    recipient?: string;
    kind?: string;
  };
  /** Contract paused. */
  contract_paused: {
    contract_id: string;
    paused: boolean;
    ledger?: number | string;
    source?: string;
  };
  /** Contract unpaused. */
  contract_unpaused: {
    contract_id: string;
    paused: boolean;
    ledger?: number | string;
    source?: string;
  };
}

export type EventType = keyof EventPayloadMap;
export type ContractEventType = EventType;
export type EventPayload<T extends EventType = EventType> = EventPayloadMap[T];

/** Integer schema version on webhook envelopes. */
export type EventSchemaVersion = number;

/** Body of a webhook delivery. Narrow on `eventType` to type `payload`. */
export type EventEnvelope<T extends EventType = EventType> = {
  [K in T]: {
    /** Stable across retries and dead-letter replays. */
    deliveryId: string;
    eventType: K;
    schemaVersion: EventSchemaVersion;
    payload: EventPayloadMap[K];
    correlationId?: string;
  };
}[T];

export type WebhookDeliveryEnvelope<T extends EventType = EventType> = EventEnvelope<T>;
export type WebhookDelivery<T extends EventType = EventType> = EventEnvelope<T>;

/** `data:` frame of the SSE stream. Its schema version is a string such as `"1.0"`. */
export type SseEvent<T extends EventType = EventType> = {
  [K in T]: { type: K; schemaVersion: string; payload: EventPayloadMap[K] };
}[T];

export type SseEventEnvelope<T extends EventType = EventType> = SseEvent<T>;
