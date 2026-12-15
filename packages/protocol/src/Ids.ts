import { Schema } from "effect"

export const AccountId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("AccountId"))
export type AccountId = typeof AccountId.Type

export const JobId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("JobId"))
export type JobId = typeof JobId.Type

// A set of images an account uploads to train a style LoRA on.
export const MoodboardId = Schema.String.check(Schema.isUUID()).pipe(Schema.brand("MoodboardId"))
export type MoodboardId = typeof MoodboardId.Type

// A node is identified by its Ed25519 public key: the 32 raw bytes, base64url
// encoded. Nobody hands out node ids, a worker makes its own.
export const NodeId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/)).pipe(Schema.brand("NodeId"))
export type NodeId = typeof NodeId.Type

// A secret the coordinator gives to the one worker that holds a lease.
export const LeaseToken = Schema.String.check(Schema.isMinLength(32)).pipe(Schema.brand("LeaseToken"))
export type LeaseToken = typeof LeaseToken.Type

// An Ed25519 signature, base64url encoded.
export const SignatureText = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/))
export type SignatureText = typeof SignatureText.Type

// A SHA-256 digest as lowercase hex.
export const Sha256Hex = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))
export type Sha256Hex = typeof Sha256Hex.Type
