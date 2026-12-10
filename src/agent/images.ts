import { Type, type ImageContent } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Photo, PhotoSearch } from "../links/photos.ts";
import { RateLimiter } from "../telegram/rateLimit.ts";

/** Images a member may create per day (the owner is not limited). */
export const IMAGES_PER_USER_PER_DAY = 10;
/** Images one answer may create. */
const IMAGES_PER_TURN = 4;
/** Web photos one answer may post. */
const PHOTOS_PER_TURN = 4;
export const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"] as const;

export type CreateImage = (options: { prompt: string; sources?: ImageContent[]; aspectRatio?: string; signal?: AbortSignal }) => Promise<Buffer>;

/** One answer in progress: who asked, the images they attached, and the images created for them. */
export interface ImageTurn {
  readonly key: string;
  readonly userId: number | undefined;
  readonly unlimited: boolean;
  readonly attached: readonly ImageContent[];
  readonly created: Buffer[];
  /** Real photos found on the web, posted with links to where they came from. */
  readonly found: Photo[];
}

const ImageParams = Type.Object({
  prompt: Type.String({ description: "Detailed description of the image to create, or of the change to make. English works best." }),
  edit: Type.Optional(
    Type.Boolean({
      description:
        "true to edit/transform an existing image: the photo the user attached or replied to, else the last image you created in this chat. false or omitted for a brand-new image.",
    }),
  ),
  aspect_ratio: Type.Optional(Type.String({ description: `One of ${ASPECT_RATIOS.join(", ")}. Omit for square (or, when editing, the source's shape).` })),
});

const PhotoParams = Type.Object({
  query: Type.String({ description: "What the photos should show, as an image search query: the full name plus what it is (鞠婧祎 写真, Eiffel Tower at night). Use the language that finds the best pictures." }),
  count: Type.Optional(Type.Integer({ description: `How many photos, 1 to ${PHOTOS_PER_TURN} (default 3)` })),
});

type ImageToolResult = Awaited<ReturnType<AgentTool<typeof ImageParams, undefined>["execute"]>>;

const text = (message: string, isError = false): ImageToolResult => ({ content: [{ type: "text", text: message }], details: undefined, isError });

/**
 * Image creation with Grok Imagine, for the chat agent (create_image tool) and
 * for /img. Created images are handed back to the bot to post; nothing is stored
 * on disk. The last created image per chat is kept in memory for "make it bluer".
 */
export class ImageStudio {
  readonly #create: CreateImage;
  readonly #daily: RateLimiter;
  readonly #turns = new Map<string, ImageTurn>();
  readonly #last = new Map<string, ImageContent>();

  readonly #perUserPerDay: () => number;

  constructor(create: CreateImage, perUserPerDay: number | (() => number) = IMAGES_PER_USER_PER_DAY) {
    this.#create = create;
    this.#perUserPerDay = typeof perUserPerDay === "function" ? perUserPerDay : () => perUserPerDay;
    this.#daily = new RateLimiter(this.#perUserPerDay, 24 * 60 * 60 * 1000);
  }

  get perUserPerDay(): number {
    return this.#perUserPerDay();
  }

  /** Images a member has left today (the limiter's view). */
  remaining(userId: number | undefined): number {
    return Math.max(0, this.perUserPerDay - this.#daily.used(String(userId ?? 0)));
  }

  /** Call when an answer starts (inside the chat's turn queue, so turns of one chat never overlap). */
  begin(key: string, who: { userId?: number; unlimited: boolean; attached?: readonly ImageContent[] }): ImageTurn {
    const turn: ImageTurn = { key, userId: who.userId, unlimited: who.unlimited, attached: who.attached ?? [], created: [], found: [] };
    this.#turns.set(key, turn);
    return turn;
  }

  /** Call when the answer is done; returns the images to post. */
  end(turn: ImageTurn): Buffer[] {
    if (this.#turns.get(turn.key) === turn) this.#turns.delete(turn.key);
    return turn.created;
  }

  /** Check and use one image of the member's daily allowance. */
  allow(userId: number | undefined, unlimited: boolean): boolean {
    return unlimited || this.#daily.take(String(userId ?? 0));
  }

  /** Create (or edit) one image and remember it as the chat's latest. */
  async create(key: string, prompt: string, options: { sources?: ImageContent[]; aspectRatio?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
    const aspectRatio = (ASPECT_RATIOS as readonly string[]).includes(options.aspectRatio ?? "") ? options.aspectRatio : undefined;
    const image = await this.#create({ prompt, sources: options.sources, aspectRatio, signal: options.signal });
    this.#remember(key, { type: "image", data: image.toString("base64"), mimeType: "image/jpeg" });
    return image;
  }

  /** /forget: drop the remembered last image of a chat (all its topics and per-question keys). */
  forgetChat(chatId: number): void {
    for (const key of [...this.#last.keys()]) {
      if (key === `tg:${chatId}` || key.startsWith(`tg:${chatId}:`)) this.#last.delete(key);
    }
  }

  lastImage(key: string): ImageContent | undefined {
    return this.#last.get(key);
  }

  tool(key: string): AgentTool<typeof ImageParams, undefined> {
    return {
      name: "create_image",
      label: "Creating image",
      description:
        "Create an image with Grok Imagine, or edit one (edit: true) such as the photo the user sent or replied to. " +
        "Use it only when someone asks you to draw, generate, design, or change a picture. The image is posted to the chat after your reply.",
      parameters: ImageParams,
      execute: async (_id, { prompt, edit, aspect_ratio }, signal) => {
        const turn = this.#turns.get(key);
        if (!turn) return text("Images can't be created here.", true);
        if (turn.created.length >= IMAGES_PER_TURN) return text(`At most ${IMAGES_PER_TURN} images per answer.`, true);
        const sources = edit ? (turn.attached.length ? [...turn.attached] : [this.#last.get(key)].filter((i) => i !== undefined)) : undefined;
        if (edit && !sources?.length) return text("There is no image to edit. Ask the user to reply to the photo they want changed.", true);
        if (!this.allow(turn.userId, turn.unlimited)) {
          return text(`This person reached today's limit of ${this.perUserPerDay} images. Tell them to try again tomorrow.`, true);
        }
        try {
          turn.created.push(await this.create(key, prompt, { sources, aspectRatio: aspect_ratio, signal }));
          return text("Done. The image will be posted right after your reply. Reply with at most one short sentence; don't describe the image.");
        } catch (error) {
          return text(`Image creation failed: ${(error as Error).message}`, true);
        }
      },
    };
  }

  /** Real photos from the web. One request counts as one image of the member's day. */
  photoTool(key: string, search: PhotoSearch): AgentTool<typeof PhotoParams, undefined> {
    return {
      name: "find_photos",
      label: "Finding photos",
      description:
        "Find real pictures on the web and post them in the chat: famous people, characters, places, animals, products, artworks. " +
        "Use it when someone asks for a picture or photo of something that exists. People: only public figures, never private persons. The photos are posted after your reply with links to their sources.",
      parameters: PhotoParams,
      execute: async (_id, { query, count }, signal) => {
        const turn = this.#turns.get(key);
        if (!turn) return text("Photos can't be posted here.", true);
        const room = PHOTOS_PER_TURN - turn.found.length;
        if (room <= 0) return text(`At most ${PHOTOS_PER_TURN} photos per answer.`, true);
        if (!this.allow(turn.userId, turn.unlimited)) {
          return text(`This person reached today's limit of ${this.perUserPerDay} images. Tell them to try again tomorrow.`, true);
        }
        const none = "No photo will be posted: say so and give an image search link. Don't draw a real person instead.";
        try {
          const photos = await search.find(query, Math.min(room, Math.max(1, count ?? 3)), signal);
          if (photos.length === 0) return text(`Nothing usable was found. ${none}`, true);
          turn.found.push(...photos);
          return text(`Done. ${photos.length} photo(s) will be posted with their sources right after your reply. Reply with at most one short sentence; don't describe them or add links.`);
        } catch (error) {
          return text(`The photo search failed: ${(error as Error).message}. ${none}`, true);
        }
      },
    };
  }

  #remember(key: string, image: ImageContent): void {
    this.#last.delete(key);
    this.#last.set(key, image);
    // Keep only recent chats' images in memory.
    while (this.#last.size > 20) this.#last.delete(this.#last.keys().next().value!);
  }
}
