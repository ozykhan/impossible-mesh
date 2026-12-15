import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Authorization } from "./Auth.ts"
import { MoodboardId, Sha256Hex } from "./Ids.ts"

// A moodboard holds between 20 and 40 images. Four of them are held out of
// training, to score the LoRA against.
export const MoodboardMinImages = 20
export const MoodboardMaxImages = 40
export const MoodboardHeldOut = 4

// The longest side of a moodboard image as the coordinator keeps it. Larger
// images are scaled down when they are uploaded.
export const MoodboardImageSide = 1024

// The account says it owns the images it uploads, or has the right to train
// on them. It is the only statement the network takes, and it is kept with
// the moodboard and every LoRA trained on it.
export const Rights = Schema.Literal("own")
export type Rights = typeof Rights.Type

export const CreateMoodboard = Schema.Struct({
  rights: Rights,
  name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))
})
export type CreateMoodboard = typeof CreateMoodboard.Type

export const AddMoodboardImage = Schema.Struct({
  // A PNG, JPEG or WebP image, base64 encoded.
  image: Schema.Uint8ArrayFromBase64,
  // What the image shows, in a few words: "a woman reading by a window". The
  // coordinator adds "in the style of <trigger>". When missing, the caption
  // is only that.
  caption: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})
export type AddMoodboardImage = typeof AddMoodboardImage.Type

// An image as the coordinator keeps it: stripped of metadata and no larger
// than 1024 pixels on its longest side.
export const MoodboardImage = Schema.Struct({
  index: Schema.Int,
  sha256: Sha256Hex,
  width: Schema.Int,
  height: Schema.Int,
  bytes: Schema.Int,
  caption: Schema.NullOr(Schema.String)
})
export type MoodboardImage = typeof MoodboardImage.Type

// open      images can be added
// training  a train job is using it
// trained   a train job delivered a LoRA from it, and its images are deleted
// deleted   its images were deleted, a day after it was made
export const MoodboardStatus = Schema.Literals(["open", "training", "trained", "deleted"])
export type MoodboardStatus = typeof MoodboardStatus.Type

export const Moodboard = Schema.Struct({
  id: MoodboardId,
  name: Schema.NullOr(Schema.String),
  rights: Rights,
  status: MoodboardStatus,
  images: Schema.Array(MoodboardImage),
  createdAt: Schema.DateTimeUtc
})
export type Moodboard = typeof Moodboard.Type

export class MoodboardNotFound extends Schema.TaggedError<MoodboardNotFound>()(
  "MoodboardNotFound",
  { id: MoodboardId },
  { httpApiStatus: 404 }
) {}

// The image was not added: it is not an image, the moodboard is full, or it is
// no longer open.
export class MoodboardRefused extends Schema.TaggedError<MoodboardRefused>()(
  "MoodboardRefused",
  { message: Schema.String },
  { httpApiStatus: 400 }
) {}

// Moodboards are private to the account that made them. Their images are
// deleted once a LoRA is trained on them, or a day after they were made.
export class MoodboardsApi extends HttpApiGroup.make("moodboards")
  .add(
    HttpApiEndpoint.post("create", "/", { payload: CreateMoodboard, success: Moodboard }),
    // One image per request, to stay well under the request size limit.
    HttpApiEndpoint.post("addImage", "/:id/images", {
      params: { id: MoodboardId },
      payload: AddMoodboardImage,
      success: MoodboardImage,
      error: [MoodboardNotFound, MoodboardRefused]
    }),
    HttpApiEndpoint.get("get", "/:id", { params: { id: MoodboardId }, success: Moodboard, error: MoodboardNotFound })
  )
  .middleware(Authorization)
  .prefix("/moodboards") {}
