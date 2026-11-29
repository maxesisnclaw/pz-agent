import { BridgeError } from "../bridge-client";
import { describeItem } from "../items";
import { waitForActionsIdle, type SkillContext, type SkillResult } from "./context";

/** read_book — read the given carried book, or the first one that is not finished yet. */
export async function readBook(ctx: SkillContext, request: { itemId?: number } = {}): Promise<SkillResult> {
  const inventory = await ctx.bridge.inventory();
  const books = inventory.items.filter((item) => item.book);
  const book = request.itemId === undefined ? books.find((entry) => !entry.book?.alreadyRead) : books.find((entry) => entry.id === request.itemId);
  if (!book) return { status: "done", summary: request.itemId === undefined ? "no unread book on the character" : `book ${request.itemId} is not carried`, detail: { reason: "no_book" } };
  try {
    await ctx.bridge.readBook(book.id);
  } catch (error) {
    if (error instanceof BridgeError && error.kind === "http") return { status: "failed", summary: `cannot read ${describeItem(book)}: ${error.code ?? error.message}`, detail: { reason: error.code } };
    throw error;
  }
  ctx.report(`reading ${describeItem(book)}`);
  const { idle } = await waitForActionsIdle(ctx, 10 * 60_000);
  return { status: idle ? "done" : "failed", summary: idle ? `finished reading ${describeItem(book)}` : `still reading ${describeItem(book)} after 10 min`, detail: { itemId: book.id } };
}
